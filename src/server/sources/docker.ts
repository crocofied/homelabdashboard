import type { Action, ContainerInfo, ItemStatus, Metrics, PortMapping, RawItem, TestResult } from '../../shared/types.ts';
import { HostError, HttpClient, readFingerprint, toHostError, type ClientResponse } from '../http.ts';
import type { PollOptions, Snapshot, Source, SourceConfig } from './types.ts';

interface ApiContainer {
  Id: string;
  Names?: string[];
  Image: string;
  Created?: number;
  State: string;
  Status: string;
  Health?: { Status?: string };
  Ports?: { IP?: string; PrivatePort: number; PublicPort?: number; Type: string }[] | null;
  Labels?: Record<string, string> | null;
}

interface ApiStats {
  cpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number; online_cpus?: number };
  memory_stats?: { usage?: number; limit?: number; stats?: { inactive_file?: number; total_inactive_file?: number } };
}

const STATS_CONCURRENCY = 4;
/** So lange wartet eine Abfrage höchstens auf die Auslastung; der Status geht vor. */
const STATS_WAIT_MS = 1_500;
const STATS_BLOCKED_MS = 5 * 60_000;
const ACTION_TIMEOUT_MS = 120_000;
const VERSION_MAX_AGE_MS = 5 * 60_000;

function parseHealth(c: ApiContainer): ContainerInfo['health'] {
  const fromField = c.Health?.Status;
  if (fromField === 'healthy' || fromField === 'unhealthy' || fromField === 'starting') return fromField;
  const match = /\((healthy|unhealthy|health: starting)\)/.exec(c.Status ?? '');
  if (!match) return null;
  return match[1] === 'health: starting' ? 'starting' : (match[1] as 'healthy' | 'unhealthy');
}

function parseStatus(state: string, health: ContainerInfo['health']): { status: ItemStatus; state: string } {
  if (state !== 'running') return { status: 'down', state };
  if (health === 'unhealthy') return { status: 'down', state: 'unhealthy' };
  if (health === 'starting') return { status: 'starting', state: 'starting' };
  return { status: 'ok', state: 'running' };
}

function parsePorts(ports: ApiContainer['Ports']): PortMapping[] {
  const seen = new Map<string, PortMapping>();
  for (const p of ports ?? []) {
    if (!p.PublicPort) continue;
    const ip = p.IP || '0.0.0.0';
    // Docker meldet IPv4 und IPv6 getrennt; "::" ist dieselbe Freigabe wie "0.0.0.0".
    const key = `${ip === '::' ? '0.0.0.0' : ip}|${p.PublicPort}|${p.Type}`;
    if (!seen.has(key)) {
      seen.set(key, { ip: ip === '::' ? '0.0.0.0' : ip, publicPort: p.PublicPort, privatePort: p.PrivatePort, proto: p.Type });
    }
  }
  return [...seen.values()].sort((a, b) => a.publicPort - b.publicPort || a.ip.localeCompare(b.ip));
}

const stateRank = (state: string): number => (state === 'running' ? 2 : state === 'restarting' ? 1 : 0);

/** Exportiert für Tests. */
export function mapContainers(hostId: number, list: ApiContainer[]): RawItem[] {
  const best = new Map<string, { item: RawItem; rank: number; created: number }>();
  for (const c of list) {
    const labels = c.Labels ?? {};
    const name = (c.Names?.[0] ?? c.Id.slice(0, 12)).replace(/^\//, '');
    const project = labels['com.docker.compose.project'] || null;
    const service = labels['com.docker.compose.service'] || null;
    const oneoff = labels['com.docker.compose.oneoff']?.toLowerCase() === 'true';
    // Der Schlüssel hängt nicht an der Container-ID, damit er eine Neuerstellung übersteht.
    const key = project && service && !oneoff
      ? `d${hostId}/c/${project}/${service}/${labels['com.docker.compose.container-number'] || '1'}`
      : `d${hostId}/n/${name}`;
    const health = parseHealth(c);
    const item: RawItem = {
      key, kind: 'container', name, ...parseStatus(c.State, health),
      container: {
        id: c.Id, image: c.Image, health, statusText: c.Status ?? '', ports: parsePorts(c.Ports), project, service, oneoff,
      },
    };
    // Während einer Neuerstellung gibt es kurz zwei Container mit gleichem Schlüssel: der laufende, sonst der neuere zählt.
    const rank = stateRank(c.State);
    const created = c.Created ?? 0;
    const current = best.get(key);
    if (!current || rank > current.rank || (rank === current.rank && created > current.created)) {
      best.set(key, { item, rank, created });
    }
  }
  return [...best.values()].map((entry) => entry.item);
}

function check(res: ClientResponse): ClientResponse {
  if (res.status === 401 || res.status === 403) {
    throw new HostError('permission', 'Socket-Proxy verweigert den Zugriff – steht die IP des Dashboards in ALLOWED_CLIENTS?', res.status);
  }
  if (res.status >= 300 && res.status < 400) throw new HostError('protocol', 'Unerwartete Weiterleitung – kein Socket-Proxy?', res.status);
  if (res.status >= 400) throw new HostError('http', `Docker meldet Fehler ${res.status}`, res.status);
  return res;
}

export class DockerSource implements Source {
  readonly type = 'docker';
  #hostId: number;
  #url: string;
  #client: HttpClient;
  #version: string | null = null;
  #versionAt = 0;
  #cpu = new Map<string, { used: number; system: number }>();
  #metrics = new Map<string, Metrics>();
  #statsRun: Promise<void> | null = null;
  #statsBlockedUntil = 0;
  #statsAvailable: boolean | null = null;

  constructor(config: SourceConfig) {
    const address = config.addresses[0];
    if (!address) throw new HostError('protocol', 'Keine Adresse hinterlegt');
    this.#hostId = config.hostId;
    this.#url = address.url;
    this.#client = new HttpClient(address.url, address.fingerprint, config.timeoutMs);
  }

  async poll(_previous: RawItem[] = [], options: PollOptions = { stats: false }): Promise<Snapshot> {
    const list = check(await this.#client.request('/containers/json?all=1')).json();
    if (!Array.isArray(list)) throw new HostError('protocol', 'Antwort stammt nicht von Docker – stimmt die Adresse?');
    if (Date.now() - this.#versionAt > VERSION_MAX_AGE_MS) {
      // Nur Zusatzinformation: Ein Fehler hier macht den Host nicht unerreichbar.
      this.#version = await this.#readVersion().catch(() => this.#version);
      this.#versionAt = Date.now();
    }
    const items = mapContainers(this.#hostId, list as ApiContainer[]);
    if (options.stats) await this.#readStats(items);
    else { this.#cpu.clear(); this.#metrics.clear(); }
    return { items, version: this.#version, clusterName: null, statsAvailable: this.#statsAvailable };
  }

  async #readStats(items: RawItem[]): Promise<void> {
    const ids = items.filter((i) => i.container && ['running', 'unhealthy', 'starting'].includes(i.state)).map((i) => i.container!.id);
    for (const map of [this.#cpu, this.#metrics] as Map<string, unknown>[]) for (const id of map.keys()) if (!ids.includes(id)) map.delete(id);
    if (Date.now() >= this.#statsBlockedUntil) {
      this.#statsRun ??= this.#refreshStats(ids).finally(() => { this.#statsRun = null; });
      await Promise.race([this.#statsRun, new Promise((r) => setTimeout(r, STATS_WAIT_MS))]);
    }
    for (const item of items) {
      const metrics = this.#metrics.get(item.container!.id);
      if (metrics) item.metrics = metrics;
    }
  }

  async #refreshStats(ids: string[]): Promise<void> {
    const queue = [...ids];
    const worker = async () => {
      for (let id = queue.shift(); id; id = queue.shift()) {
        try {
          const allowed = await this.#readContainer(id);
          this.#statsAvailable = allowed;
          if (allowed) continue;
          this.#statsBlockedUntil = Date.now() + STATS_BLOCKED_MS;
          this.#metrics.clear();
          return;
        } catch { /* Auslastung ist nur Zusatzinformation */ }
      }
    };
    await Promise.all(Array.from({ length: STATS_CONCURRENCY }, worker));
  }

  /** false = vom Socket-Proxy gesperrt */
  async #readContainer(id: string): Promise<boolean> {
    // one-shot liefert sofort einen Messpunkt; die CPU-Last ergibt sich aus dem Abstand zum vorherigen.
    const res = await this.#client.request(`/containers/${encodeURIComponent(id)}/stats?stream=false&one-shot=true`);
    if (res.status === 403 || res.status === 405) return false;
    if (res.status !== 200) return true;
    const { cpu_stats: cpu, memory_stats: memory } = res.json() as ApiStats;
    const used = cpu?.cpu_usage?.total_usage ?? 0;
    const system = cpu?.system_cpu_usage ?? 0;
    const before = this.#cpu.get(id);
    this.#cpu.set(id, { used, system });
    const elapsed = before ? system - before.system : 0;
    // Wie "docker stats": Dateicache, den der Kernel jederzeit freigeben kann, zählt nicht mit.
    const cache = memory?.stats?.inactive_file ?? memory?.stats?.total_inactive_file ?? 0;
    this.#metrics.set(id, {
      cpu: before && elapsed > 0 && used >= before.used ? Math.min(1, (used - before.used) / elapsed) : this.#metrics.get(id)?.cpu ?? null,
      cpus: cpu?.online_cpus ?? null, mem: memory?.usage === undefined ? null : Math.max(0, memory.usage - cache), maxMem: memory?.limit ?? null,
      disk: null, maxDisk: null, uptime: null,
    });
    return true;
  }

  async #readVersion(): Promise<string | null> {
    const body = check(await this.#client.request('/version')).json() as { Version?: string };
    return body.Version ?? null;
  }

  async test(): Promise<TestResult> {
    try {
      const { items, version } = await this.poll();
      const active = items.filter((i) => i.status === 'ok' || i.status === 'starting');
      const running = active.length;
      const stats = active[0] ? await this.#readContainer(active[0].container!.id).catch(() => true) : true;
      return {
        ok: true,
        summary: `Docker ${version ?? ''} erreichbar: ${items.length} Container gefunden, ${running} laufen.`.replace('  ', ' '),
        addresses: [{ url: this.#url, ok: true, error: null, seenFingerprint: null }],
        warnings: stats ? [] : ['Auslastung pro Container ist gesperrt: Die compose.yaml des Socket-Proxys stammt aus einer älteren Version.'],
        canAct: await this.#canAct(),
      };
    } catch (err) {
      const e = toHostError(err);
      const seenFingerprint = e.code === 'tls' && this.#url.startsWith('https:') ? await readFingerprint(this.#url, 5_000) : null;
      return {
        ok: false, summary: e.message, warnings: [], canAct: null,
        addresses: [{ url: this.#url, ok: false, error: e.message, seenFingerprint }],
      };
    }
  }

  /** Startet absichtlich einen nicht existierenden Container: 404 kommt von Docker, 403 vom Proxy. */
  async #canAct(): Promise<boolean | null> {
    try {
      const res = await this.#client.request('/containers/homelab-zentrale-rechtetest/start', { method: 'POST' });
      return res.status === 404 ? true : res.status === 403 || res.status === 405 ? false : null;
    } catch {
      return null;
    }
  }

  async act(item: RawItem, action: Action): Promise<void> {
    const id = item.container?.id;
    if (!id) throw new HostError('protocol', 'Kein Container');
    const res = await this.#client.request(`/containers/${encodeURIComponent(id)}/${action}`, {
      method: 'POST', timeoutMs: ACTION_TIMEOUT_MS,
    });
    if (res.status === 204 || res.status === 304) return;
    if (res.status === 404) throw new HostError('http', 'Container existiert nicht mehr', 404);
    if (res.status === 403 || res.status === 405) {
      throw new HostError('permission', 'Socket-Proxy erlaubt keine Aktionen – Variante "mit-aktionen" verwenden', res.status);
    }
    let detail = '';
    try { detail = String((res.json() as { message?: string }).message ?? ''); } catch { /* kein JSON */ }
    throw new HostError('http', detail ? `Docker: ${detail.slice(0, 300)}` : `Docker meldet Fehler ${res.status}`, res.status);
  }

  close(): void { this.#client.close(); }
}
