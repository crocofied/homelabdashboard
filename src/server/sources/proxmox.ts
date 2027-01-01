import net from 'node:net';
import type { Action, AddressTest, Metrics, RawItem, TestResult } from '../../shared/types.ts';
import { HostError, HttpClient, readFingerprint, toHostError, type ClientResponse, type RequestOptions } from '../http.ts';
import type { Snapshot, Source, SourceConfig } from './types.ts';

interface Resource {
  storage?: string; shared?: number | boolean; plugintype?: string;
  type: string; node?: string; vmid?: number; name?: string; status?: string; template?: number | boolean; lock?: string;
  cpu?: number; maxcpu?: number; mem?: number; maxmem?: number; disk?: number; maxdisk?: number; uptime?: number;
}
interface ClusterEntry { type: string; name: string; ip?: string }
interface Interface { name?: string; inet?: string; inet6?: string; 'ip-addresses'?: { 'ip-address'?: string }[] }

const IP_MAX_AGE_MS = 5 * 60_000;
const IP_RETRY_MS = 60_000;
const IP_CONCURRENCY = 4;
/** So lange wartet eine Abfrage höchstens auf IP-Adressen; der Rest kommt mit der nächsten. */
const IP_WAIT_MS = 2_000;
const CLUSTER_MAX_AGE_MS = 60_000;
/** /cluster/resources hinkt nach einer Aktion einige Sekunden hinterher. Solange zählt der Live-Status des Gasts. */
const WATCH_MS = 45_000;
/** Geordnetes Herunterfahren, danach hartes Ausschalten. */
const SHUTDOWN_SECONDS = 120;
const TASK_LIMIT_MS = 200_000;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

function metrics(r: Resource, isVm: boolean): Metrics {
  return {
    cpu: num(r.cpu), cpus: num(r.maxcpu), mem: num(r.mem), maxMem: num(r.maxmem),
    // Für VMs meldet Proxmox hier immer 0 – das wäre als "leer" irreführend.
    disk: isVm ? null : num(r.disk), maxDisk: num(r.maxdisk), uptime: num(r.uptime),
  };
}

/** Interne Docker-Netze gibt es auf jedem Docker-Gast gleich; sie taugen nicht zur Zuordnung. */
const IGNORED_INTERFACES = /^(lo|docker\d*|br-|veth|cni|flannel|virbr)/;

export function usableIps(interfaces: Interface[]): string[] {
  const ips = new Set<string>();
  for (const iface of interfaces) {
    if (IGNORED_INTERFACES.test(iface.name ?? '')) continue;
    const raw = [iface.inet, iface.inet6, ...(iface['ip-addresses'] ?? []).map((a) => a['ip-address'])];
    for (const entry of raw) {
      const ip = entry?.split('/')[0]?.toLowerCase();
      if (!ip || !net.isIP(ip) || ip.startsWith('127.') || ip === '::1' || ip.startsWith('fe80:')) continue;
      ips.add(ip);
    }
  }
  return [...ips].sort((a, b) => net.isIP(a) - net.isIP(b));
}

/** Feste IPs aus der Konfiguration: LXC net0 "ip=…", VM ipconfig0 "ip=…" (Cloud-Init). */
export function configIps(config: Record<string, unknown>): string[] {
  const ips: string[] = [];
  for (const [key, value] of Object.entries(config)) {
    if (!/^(net|ipconfig)\d+$/.test(key) || typeof value !== 'string') continue;
    for (const match of value.matchAll(/(?:^|,)ip6?=([^,/]+)/g)) if (net.isIP(match[1]!)) ips.push(match[1]!.toLowerCase());
  }
  return ips;
}

function check(res: ClientResponse): ClientResponse {
  if (res.status >= 200 && res.status < 300) return res;
  // Proxmox schreibt den Grund in die HTTP-Statuszeile.
  const reason = res.statusText.slice(0, 300);
  if (res.status === 401) throw new HostError('auth', 'Token wird abgelehnt – Token-ID, Secret oder Ablaufdatum prüfen', 401);
  if (res.status === 403) throw new HostError('permission', `Token fehlen Rechte${/\(([^)]+)\)/.test(reason) ? `: ${reason}` : ''}`, 403);
  if (res.status >= 300 && res.status < 400) throw new HostError('protocol', 'Unerwartete Weiterleitung – keine Proxmox-API?', res.status);
  throw new HostError('http', `Proxmox meldet Fehler ${res.status}${reason ? `: ${reason}` : ''}`, res.status);
}

export class ProxmoxSource implements Source {
  readonly type = 'proxmox';
  #config: SourceConfig;
  #clients: HttpClient[];
  #active = 0;
  #cluster: { name: string | null; ips: Map<string, string>; at: number } = { name: null, ips: new Map(), at: 0 };
  #version: string | null = null;
  #ips = new Map<number, { ips: string[]; nextAt: number }>();
  #ipRefresh: Promise<void> | null = null;
  #watch = new Map<number, number>();

  constructor(config: SourceConfig) {
    this.#config = config;
    if (!config.addresses.length) throw new HostError('protocol', 'Keine Adresse hinterlegt');
    this.#clients = config.addresses.map((a) => new HttpClient(a.url, a.fingerprint, config.timeoutMs));
  }

  async #call(client: HttpClient, path: string, options: RequestOptions = {}): Promise<unknown> {
    const { tokenId, secret } = this.#config;
    if (!tokenId || !secret) throw new HostError('auth', 'Kein lesbarer Token hinterlegt – bitte neu eintragen (SECRET_KEY geändert?)');
    const res = check(await client.request(`/api2/json${path}`, {
      ...options,
      headers: {
        Authorization: `PVEAPIToken=${tokenId}=${secret}`,
        ...(options.body !== undefined ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      },
    }));
    return (res.json() as { data?: unknown } | null)?.data;
  }

  #get(path: string): Promise<unknown> { return this.#call(this.#clients[this.#active]!, path); }

  /** Fragt die zuletzt funktionierende Adresse zuerst; bei Verbindungsfehlern die übrigen Cluster-Nodes. */
  async #resources(): Promise<Resource[]> {
    let failure: HostError | null = null;
    for (let i = 0; i < this.#clients.length; i++) {
      const index = (this.#active + i) % this.#clients.length;
      try {
        const data = await this.#call(this.#clients[index]!, '/cluster/resources');
        if (!Array.isArray(data)) throw new HostError('protocol', 'Antwort stammt nicht von Proxmox – stimmt die Adresse?');
        this.#active = index;
        return data as Resource[];
      } catch (err) {
        const e = toHostError(err);
        failure ??= e;
        if (!e.isConnection) throw e;
      }
    }
    throw failure!;
  }

  async #readCluster(): Promise<void> {
    if (Date.now() - this.#cluster.at < CLUSTER_MAX_AGE_MS) return;
    const [status, version] = await Promise.allSettled([this.#get('/cluster/status'), this.#get('/version')]);
    if (status.status === 'fulfilled' && Array.isArray(status.value)) {
      const entries = status.value as ClusterEntry[];
      this.#cluster = {
        name: entries.find((e) => e.type === 'cluster')?.name ?? null,
        ips: new Map(entries.filter((e) => e.type === 'node' && e.ip).map((e) => [e.name, e.ip!.toLowerCase()])),
        at: Date.now(),
      };
    } else {
      this.#cluster.at = Date.now();
    }
    if (version.status === 'fulfilled') this.#version = (version.value as { version?: string })?.version ?? null;
  }

  async poll(previous: RawItem[]): Promise<Snapshot> {
    const resources = await this.#resources();
    const nodes = resources.filter((r) => r.type === 'node' && r.node);
    // Ohne Rechte antwortet Proxmox mit einer leeren Liste statt mit einem Fehler.
    // Das darf nicht so aussehen, als wären alle Gäste gelöscht.
    if (!nodes.length) throw new HostError('permission', 'Token ist gültig, sieht aber keine Nodes – Leserechte fehlen (Sys.Audit auf /)');
    const guests = resources.filter((r) => (r.type === 'lxc' || r.type === 'qemu') && r.vmid && r.node && !r.template);

    await this.#readCluster();
    await this.#applyLiveStatus(guests);
    for (const item of previous) {
      if (item.guest?.ips.length && !this.#ips.has(item.guest.vmid)) this.#ips.set(item.guest.vmid, { ips: item.guest.ips, nextAt: 0 });
    }
    this.#ipRefresh ??= this.#refreshIps(guests).finally(() => { this.#ipRefresh = null; });
    await Promise.race([this.#ipRefresh, sleep(IP_WAIT_MS)]);

    const prefix = `p${this.#config.hostId}`;
    const offline = new Set(nodes.filter((n) => n.status !== 'online').map((n) => n.node));
    const items: RawItem[] = nodes.map((n) => ({
      key: `${prefix}/node/${n.node}`, kind: 'node', name: n.node!,
      status: n.status === 'online' ? 'ok' : n.status === 'offline' ? 'down' : 'unknown',
      state: n.status ?? 'unknown', metrics: metrics(n, false),
      nodeIps: this.#cluster.ips.has(n.node!) ? [this.#cluster.ips.get(n.node!)!] : [],
    }));
    for (const g of guests) {
      const unknown = offline.has(g.node) || !['running', 'stopped', 'paused', 'suspended'].includes(g.status ?? '');
      const backup = !unknown && g.status !== 'running' && g.lock === 'backup';
      items.push({
        key: `${prefix}/guest/${g.vmid}`, kind: 'guest', name: g.name || `${g.type === 'lxc' ? 'LXC' : 'VM'} ${g.vmid}`,
        status: unknown ? 'unknown' : backup ? 'starting' : g.status === 'running' ? 'ok' : 'down',
        state: unknown ? 'unknown' : backup ? 'backup' : g.status!,
        metrics: metrics(g, g.type === 'qemu'),
        guest: { vmid: g.vmid!, type: g.type as 'lxc' | 'qemu', node: g.node!, ips: this.#ips.get(g.vmid!)?.ips ?? [] },
      });
    }
    items.push(...this.#storages(resources, offline));
    return { items, version: this.#version, clusterName: this.#cluster.name };
  }

  #storages(resources: Resource[], offline: Set<string | undefined>): RawItem[] {
    const found = new Map<string, RawItem>();
    for (const r of resources) {
      if (r.type !== 'storage' || !r.storage || !r.node) continue;
      // Gemeinsamen Speicher meldet jeder Node einzeln – einmal reicht.
      const key = `p${this.#config.hostId}/storage/${r.shared ? r.storage : `${r.node}/${r.storage}`}`;
      const ok = r.status === 'available' && !offline.has(r.node) && (r.maxdisk ?? 0) > 0;
      if (found.get(key)?.status === 'ok') continue;
      found.set(key, {
        key, kind: 'storage', name: r.shared ? r.storage : `${r.storage} (${r.node})`, status: ok ? 'ok' : 'unknown', state: ok ? 'available' : 'unknown',
        metrics: { cpu: null, cpus: null, mem: null, maxMem: null, disk: num(r.disk), maxDisk: num(r.maxdisk), uptime: null },
        storage: { node: r.node, shared: Boolean(r.shared), type: r.plugintype ?? '' },
      });
    }
    return [...found.values()];
  }

  async #applyLiveStatus(guests: Resource[]): Promise<void> {
    const now = Date.now();
    await Promise.all(guests.map(async (g) => {
      const until = this.#watch.get(g.vmid!);
      if (until === undefined) return;
      if (until < now) { this.#watch.delete(g.vmid!); return; }
      try {
        const live = await this.#get(`/nodes/${encodeURIComponent(g.node!)}/${g.type}/${g.vmid}/status/current`) as Resource;
        if (live?.status) Object.assign(g, { status: live.status, uptime: live.uptime, cpu: live.cpu, mem: live.mem });
      } catch { /* dann gilt weiter die Übersicht */ }
    }));
  }

  async #refreshIps(guests: Resource[]): Promise<void> {
    const now = Date.now();
    const known = new Set(guests.map((g) => g.vmid!));
    for (const vmid of this.#ips.keys()) if (!known.has(vmid)) this.#ips.delete(vmid);

    const queue = guests.filter((g) => g.status === 'running' && (this.#ips.get(g.vmid!)?.nextAt ?? 0) <= now);
    const worker = async () => {
      for (let g = queue.shift(); g; g = queue.shift()) {
        const old = this.#ips.get(g.vmid!)?.ips ?? [];
        const found = await this.#readIps(g);
        this.#ips.set(g.vmid!, {
          ips: found.length ? found : old,
          nextAt: Date.now() + (found.length ? IP_MAX_AGE_MS : IP_RETRY_MS),
        });
      }
    };
    await Promise.all(Array.from({ length: IP_CONCURRENCY }, worker));
  }

  async #readIps(g: Resource): Promise<string[]> {
    const base = `/nodes/${encodeURIComponent(g.node!)}/${g.type}/${g.vmid}`;
    try {
      const data = g.type === 'lxc'
        ? await this.#get(`${base}/interfaces`)
        : (await this.#get(`${base}/agent/network-get-interfaces`) as { result?: unknown })?.result;
      if (Array.isArray(data)) {
        const ips = usableIps(data as Interface[]);
        if (ips.length) return ips;
      }
    } catch { /* kein Guest-Agent oder kein Recht – Konfiguration versuchen */ }
    try {
      return configIps((await this.#get(`${base}/config`) as Record<string, unknown>) ?? {});
    } catch {
      return [];
    }
  }

  async test(): Promise<TestResult> {
    const probes = this.#clients.map(async (client, i): Promise<AddressTest & { resources: Resource[]; client: HttpClient }> => {
      const address = this.#config.addresses[i]!;
      try {
        const data = await this.#call(client, '/cluster/resources');
        if (!Array.isArray(data)) throw new HostError('protocol', 'Antwort stammt nicht von Proxmox – stimmt die Adresse?');
        return { url: address.url, ok: true, error: null, seenFingerprint: null, resources: data as Resource[], client };
      } catch (err) {
        const e = toHostError(err);
        const seenFingerprint = e.code === 'tls' ? await readFingerprint(address.url, this.#config.timeoutMs) : null;
        return { url: address.url, ok: false, error: e.message, seenFingerprint, resources: [], client };
      }
    });
    const results = await Promise.all(probes);
    const addresses = results.map(({ url, ok, error, seenFingerprint }) => ({ url, ok, error, seenFingerprint }));
    const good = results.find((r) => r.ok);
    if (!good) return { ok: false, summary: addresses[0]!.error!, addresses, warnings: [], canAct: null };

    const warnings: string[] = [];
    const count = (type: string) => good.resources.filter((r) => r.type === type && !r.template).length;
    const nodes = count('node');
    let canAct: boolean | null = null;
    try {
      const tree = await this.#call(good.client, '/access/permissions') as Record<string, Record<string, unknown>>;
      const has = (privilege: string) => Object.values(tree ?? {}).some((p) => privilege in p);
      canAct = has('VM.PowerMgmt');
      if (nodes && !has('VM.Audit')) warnings.push('Recht VM.Audit fehlt: LXCs und VMs bleiben unsichtbar.');
      if (!has('VM.GuestAgent.Audit')) warnings.push('Recht VM.GuestAgent.Audit fehlt (erst ab Proxmox VE 9): IPs von VMs werden nicht erkannt.');
      if (!has('Datastore.Audit')) warnings.push('Recht Datastore.Audit fehlt: Proxmox-Speicher werden nicht angezeigt und nicht auf Platzmangel geprüft.');
      const excessive = ['VM.Allocate', 'VM.Config.Options', 'VM.Console', 'Sys.Modify', 'Sys.Console', 'Datastore.Allocate', 'Permissions.Modify'].filter(has);
      if (excessive.length) warnings.push(`Der Token darf mehr als nötig (${excessive.join(', ')}). Besser einen Token nach README anlegen.`);
    } catch { /* nur Zusatzinformation */ }

    const summary = nodes
      ? `Proxmox erreichbar: ${nodes} ${nodes === 1 ? 'Node' : 'Nodes'}, ${count('lxc')} LXCs, ${count('qemu')} VMs gefunden.`
      : 'Token ist gültig, sieht aber keine Nodes – Leserechte fehlen (Sys.Audit auf /). Bei getrennten Rechten muss die Rolle dem Benutzer und dem Token zugewiesen sein.';
    return { ok: nodes > 0, summary, addresses, warnings, canAct };
  }

  async act(item: RawItem, action: Action): Promise<void> {
    const guest = item.guest;
    if (!guest) throw new HostError('protocol', 'Nur LXCs und VMs lassen sich schalten');
    const client = this.#clients[this.#active]!;
    const node = encodeURIComponent(guest.node);
    const command = { start: 'start', stop: 'shutdown', restart: 'reboot' }[action];
    const body = { start: '', stop: `forceStop=1&timeout=${SHUTDOWN_SECONDS}`, restart: `timeout=${SHUTDOWN_SECONDS}` }[action];
    let upid: unknown;
    try {
      upid = await this.#call(client, `/nodes/${node}/${guest.type}/${guest.vmid}/status/${command}`, { method: 'POST', body });
    } catch (err) {
      const e = toHostError(err);
      if (e.code === 'permission') throw new HostError('permission', 'Dem Token fehlt das Recht VM.PowerMgmt (siehe README, Schritt Power-Rechte)', 403);
      throw e;
    }
    this.#watch.set(guest.vmid, Date.now() + TASK_LIMIT_MS + WATCH_MS);
    try {
      if (typeof upid === 'string') await this.#waitForTask(client, node, upid);
    } finally {
      this.#watch.set(guest.vmid, Date.now() + WATCH_MS);
    }
  }

  async #waitForTask(client: HttpClient, node: string, upid: string): Promise<void> {
    const deadline = Date.now() + TASK_LIMIT_MS;
    let failures = 0;
    while (Date.now() < deadline) {
      await sleep(Math.min(1_000, this.#config.timeoutMs));
      try {
        const task = await this.#call(client, `/nodes/${node}/tasks/${encodeURIComponent(upid)}/status`) as { status?: string; exitstatus?: string };
        failures = 0;
        if (task?.status !== 'stopped') continue;
        if (task.exitstatus === 'OK' || task.exitstatus?.startsWith('WARNINGS')) return;
        throw new HostError('http', `Proxmox: ${(task.exitstatus ?? 'Aufgabe fehlgeschlagen').slice(0, 300)}`);
      } catch (err) {
        const e = toHostError(err);
        if (!e.isConnection || ++failures >= 5) throw e;
      }
    }
    throw new HostError('timeout', 'Proxmox hat die Aufgabe nicht rechtzeitig abgeschlossen');
  }

  close(): void { for (const client of this.#clients) client.close(); }
}
