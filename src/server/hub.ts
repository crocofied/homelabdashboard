import { hostname } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import type {
  Action, FullState, HistoryEntry, HostInput, HostView, ItemStatus, ItemView, JobView, LayoutInput, Meta, PrefsPatch, RawItem, StatePatch, TestResult,
} from '../shared/types.ts';
import { beginStop, evaluate, finishStop, newAlertState, resumeWatch, type AlertEvent, type AlertNode, type AlertState } from './alerts.ts';
import type { Config } from './config.ts';
import type { SecretBox } from './crypto.ts';
import { transaction } from './db.ts';
import { History } from './history.ts';
import { HostStore, InputError, type HostRecord } from './hosts.ts';
import { toHostError } from './http.ts';
import { friendlyName, visibleByDefault, type IconStore } from './icons.ts';
import type { Layout } from './layout.ts';
import { cleanUrl, suggestLinks } from './links.ts';
import { log } from './log.ts';
import { findParent, Resolver } from './mapping.ts';
import { digest, isQuiet, type Monitoring } from './monitoring.ts';
import type { Message, Notifier } from './ntfy.ts';
import { Prober } from './probes.ts';
import { createSource } from './sources/index.ts';
import type { Source } from './sources/types.ts';
import type { Watchdog } from './watchdog.ts';

interface Prefs {
  key: string; host_id: number | null; source_name: string;
  name: string | null; icon: string | null; url: string | null; visible: number | null; favorite: number; muted: number;
  important: number; probe: number | null; group_id: number | null; position: number | null;
}

export interface HubDeps {
  db: DatabaseSync; config: Config; box: SecretBox; icons: IconStore; notifier: Notifier; monitoring: Monitoring; layout: Layout; watchdog: Watchdog;
}

/** Alles, was eine Meldung über ihr Objekt wissen muss */
interface Subject { title: string; kind: string; host: string | null; cause: string; important: boolean; silent: string | null; disk?: string }

interface Runtime {
  record: HostRecord;
  source: Source;
  status: 'ok' | 'connecting' | 'unreachable';
  error: string | null;
  items: Map<string, RawItem>;
  version: string | null;
  clusterName: string | null;
  lastDataAt: number | null;
  unreachableSince: number | null;
  ips: string[];
  timer: NodeJS.Timeout | null;
  polling: Promise<void> | null;
  closed: boolean;
  savedSignature: string;
  savedAt: number;
  attemptAt: number;
  statsAvailable: boolean | null;
}

const SAVE_EVERY_MS = 5 * 60_000;
/** Docker gibt beim Stoppen 10 Sekunden Zeit. */
const SETTLE_MS = 3_000;
const JOB_KEEP_MS = 60_000;
const ACTION_WORDS: Record<Action, string> = { start: 'Start', stop: 'Stop', restart: 'Neustart' };

/** So lange darf eine Abfrageschleife ohne Ergebnis bleiben, bevor das Dashboard als hängend gilt. */
const STUCK_MS = 5 * 60_000;
const DISK = '#disk';
const SECTIONS = ['hosts', 'items', 'jobs', 'groups'] as const;
const LINK = 'l/';

export const hostKey = (id: number): string => `host:${id}`;

function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return `${Math.max(1, Math.round(ms / 1000))} Sek.`;
  if (minutes < 120) return `${minutes} Min.`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} Std. ${minutes % 60} Min.` : `${Math.floor(hours / 24)} Tage`;
}

const CAUSES: Record<string, string> = {
  unhealthy: 'Healthcheck schlägt fehl', restarting: 'startet ständig neu', paused: 'ist pausiert', suspended: 'ist pausiert', offline: 'ist offline',
  'no-response': 'Weboberfläche antwortet nicht',
};
const causeText = (state: string): string => CAUSES[state] ?? 'ist gestoppt';
const kindName = (item: RawItem): string =>
  item.kind === 'node' ? 'Node' : item.kind === 'storage' ? 'Speicher' : item.guest ? (item.guest.type === 'lxc' ? 'LXC' : 'VM') : 'Container';

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** Herzstück: fragt alle Hosts unabhängig voneinander ab, hält den Gesamtstand und löst Alarme aus. */
export class Hub {
  #db: DatabaseSync;
  #config: Config;
  #icons: IconStore;
  #notifier: Notifier;
  #store: HostStore;
  #resolver = new Resolver();
  #runtimes = new Map<number, Runtime>();
  #prefs = new Map<string, Prefs>();
  #alerts = new Map<string, AlertState>();
  #savedAlerts = new Map<string, string>();
  #jobs = new Map<number, JobView & { finishedAt: number | null }>();
  #nextJob = Date.now();
  #sent = Object.fromEntries(SECTIONS.map((s) => [s, new Map<string, string>()])) as Record<(typeof SECTIONS)[number], Map<string, string>>;
  #monitoring: Monitoring;
  #layout: Layout;
  #watchdog: Watchdog;
  #prober: Prober;
  #history: History;
  #sentMeta = '';
  #listeners = new Set<(patch: StatePatch) => void>();
  #emitTimer: NodeJS.Timeout | null = null;
  #tick: NodeJS.Timeout | null = null;
  #stopped = false;
  #ownHostname = hostname();

  constructor({ db, config, box, icons, notifier, monitoring, layout, watchdog }: HubDeps) {
    this.#db = db;
    this.#config = config;
    this.#icons = icons;
    this.#notifier = notifier;
    this.#store = new HostStore(db, box);
    this.#monitoring = monitoring;
    this.#layout = layout;
    this.#watchdog = watchdog;
    this.#history = new History(db);
    this.#prober = new Prober(db, config.timeoutMs, config.probeMs);
    this.#prober.onChange = () => this.#refresh();
    notifier.onChange = watchdog.onChange = () => this.#scheduleEmit();
  }

  // ---------- Lebenszyklus ----------

  start(): void {
    for (const row of this.#db.prepare('SELECT * FROM prefs').all() as unknown as Prefs[]) this.#prefs.set(row.key, row);
    for (const row of this.#db.prepare('SELECT key, json FROM alert_states').all() as { key: string; json: string }[]) {
      const state = { ...newAlertState(), ...(JSON.parse(row.json) as AlertState) };
      // Ein vor dem Neustart begonnener Stop ist inzwischen abgeschlossen.
      if (state.selfStopped === 'pending') state.selfStopped = 'done';
      this.#alerts.set(row.key, state);
      this.#savedAlerts.set(row.key, row.json);
    }
    for (const record of this.#store.list()) this.#open(record);
    this.#refresh();
    this.#tick = setInterval(() => this.#onTick(), Math.min(5_000, this.#config.pollMs));
  }

  async stop(): Promise<void> {
    if (this.#tick) clearInterval(this.#tick);
    if (this.#emitTimer) clearTimeout(this.#emitTimer);
    this.#stopped = true;
    this.#prober.stop();
    for (const rt of this.#runtimes.values()) { this.#saveSnapshot(rt, true); this.#close(rt); }
    this.#saveAlerts();
    this.#runtimes.clear();
    await this.#notifier.settle(SETTLE_MS);
  }

  #open(record: HostRecord): void {
    const row = this.#db.prepare('SELECT at, json FROM snapshots WHERE host_id = ?').get(record.id) as { at: number; json: string } | undefined;
    const cached = row ? JSON.parse(row.json) as { items: RawItem[]; version: string | null; clusterName: string | null } : null;
    const rt: Runtime = {
      record, source: createSource(record.type, this.#store.sourceConfig(record, this.#config.timeoutMs)),
      status: 'connecting', error: null, items: new Map((cached?.items ?? []).map((i) => [i.key, i])),
      version: cached?.version ?? null, clusterName: cached?.clusterName ?? null, lastDataAt: row?.at ?? null,
      unreachableSince: null, ips: [], timer: null, polling: null, closed: false, savedSignature: '', savedAt: 0,
      attemptAt: Date.now(), statsAvailable: null,
    };
    this.#runtimes.set(record.id, rt);
    void this.#poll(rt);
  }

  #close(rt: Runtime): void {
    rt.closed = true;
    if (rt.timer) clearTimeout(rt.timer);
    rt.source.close();
  }

  // ---------- Abfragen ----------

  /** Jeder Host hat seine eigene Schleife; ein hängender Host verzögert nur sich selbst. */
  #poll(rt: Runtime): Promise<void> {
    if (rt.closed) return Promise.resolve();
    if (rt.timer) clearTimeout(rt.timer);
    return (rt.polling ??= this.#pollOnce(rt).finally(() => {
      rt.polling = null;
      if (!rt.closed) rt.timer = setTimeout(() => void this.#poll(rt), this.#config.pollMs);
    }));
  }

  async #pollOnce(rt: Runtime): Promise<void> {
    try {
      const [snapshot, ips] = await Promise.all([
        rt.source.poll([...rt.items.values()], { stats: this.#listeners.size > 0 }),
        rt.record.type === 'docker' ? this.#resolver.resolve(new URL(rt.record.addresses[0]!.url).hostname) : [],
      ]);
      if (rt.closed) return;
      const now = Date.now();
      const previousAt = rt.lastDataAt;
      const items = new Map<string, RawItem>();
      for (const item of snapshot.items) {
        const old = rt.items.get(item.key);
        if (item.status === 'unknown' && old) {
          // Node offline: letzte echte Werte zeigen statt Nullen.
          items.set(item.key, {
            ...item, state: old.state, metrics: old.metrics, staleAt: old.status === 'unknown' ? old.staleAt ?? null : previousAt,
          });
        } else {
          items.set(item.key, item);
        }
      }
      this.#adoptPrefs(rt, items);
      if (rt.status !== 'ok') log.info(`Host "${rt.record.name}": erreichbar`);
      Object.assign(rt, {
        status: 'ok', error: null, items, version: snapshot.version, clusterName: snapshot.clusterName,
        statsAvailable: snapshot.statsAvailable ?? null, lastDataAt: now, unreachableSince: null, ips: ips.length ? ips : rt.ips,
      });
      this.#saveSnapshot(rt, false);
    } catch (err) {
      if (rt.closed) return;
      const known = toHostError(err);
      if (!(err instanceof Error && 'code' in err)) log.error(`Host "${rt.record.name}": interner Fehler ${err instanceof Error ? err.name : ''}`);
      if (rt.status !== 'unreachable') {
        rt.unreachableSince = Date.now();
        log.warn(`Host "${rt.record.name}": nicht erreichbar (${known.message})`);
        this.#saveSnapshot(rt, true);
      }
      rt.status = 'unreachable';
      rt.error = known.message;
    }
    rt.attemptAt = Date.now();
    this.#refresh();
  }

  #refresh(): void {
    this.#syncProbes();
    this.#checkAlerts();
    this.#scheduleEmit();
  }

  /** Geprüft wird nur, was läuft: Bei gestoppten Diensten steht die Antwort schon fest. */
  #syncProbes(): void {
    const wanted = new Map<string, string>();
    for (const rt of this.#runtimes.values()) {
      if (rt.status !== 'ok') continue;
      for (const item of rt.items.values()) {
        if (item.status !== 'ok' || item.container?.oneoff || (item.kind !== 'guest' && item.kind !== 'container')) continue;
        const prefs = this.#prefs.get(item.key);
        const url = prefs?.probe === 0 ? null : this.#urlOf(rt, item, prefs);
        if (url) wanted.set(item.key, url);
      }
    }
    for (const link of this.#layout.links) if (this.#prefs.get(LINK + link.id)?.probe !== 0) wanted.set(LINK + link.id, link.url);
    this.#prober.sync(wanted);
  }

  #suggestions(rt: Runtime, item: RawItem): string[] {
    return item.container ? suggestLinks(item.container.ports, new URL(rt.record.addresses[0]!.url).hostname) : [];
  }
  #urlOf(rt: Runtime, item: RawItem, prefs: Prefs | undefined): string | null {
    return prefs?.url != null ? prefs.url || null : this.#suggestions(rt, item)[0] ?? null;
  }

  /** Anpassungen mitnehmen, wenn ein Container unter gleichem Namen anders verwaltet wird (z. B. docker run → compose). */
  #adoptPrefs(rt: Runtime, items: Map<string, RawItem>): void {
    for (const item of items.values()) {
      if (item.kind !== 'container' || this.#prefs.has(item.key) || rt.items.has(item.key)) continue;
      const orphan = [...this.#prefs.values()].find((p) => p.host_id === rt.record.id && p.source_name === item.name && !items.has(p.key));
      if (!orphan) continue;
      this.#db.prepare('UPDATE prefs SET key = ? WHERE key = ?').run(item.key, orphan.key);
      this.#prefs.delete(orphan.key);
      this.#prefs.set(item.key, { ...orphan, key: item.key });
      const alert = this.#alerts.get(orphan.key);
      if (alert) { this.#alerts.delete(orphan.key); this.#alerts.set(item.key, alert); }
    }
  }

  /** Schont SD-Karten: schreibt nur bei echten Änderungen, sonst alle paar Minuten. */
  #saveSnapshot(rt: Runtime, force: boolean): void {
    if (rt.lastDataAt === null) return;
    const signature = JSON.stringify([...rt.items.values()].map((i) => [i.key, i.status, i.state, i.guest, i.container?.id, i.container?.ports]));
    if (!force && signature === rt.savedSignature && Date.now() - rt.savedAt < SAVE_EVERY_MS) return;
    this.#db.prepare('INSERT INTO snapshots (host_id, at, json) VALUES (?,?,?) ON CONFLICT (host_id) DO UPDATE SET at=excluded.at, json=excluded.json')
      .run(rt.record.id, rt.lastDataAt, JSON.stringify({ items: [...rt.items.values()], version: rt.version, clusterName: rt.clusterName }));
    rt.savedSignature = signature;
    rt.savedAt = Date.now();
  }

  #onTick(): void {
    const now = Date.now();
    for (const [id, job] of this.#jobs) if (job.finishedAt && now - job.finishedAt > JOB_KEEP_MS) this.#jobs.delete(id);
    this.#prober.run();
    this.#history.purge(now);
    this.#checkAlerts();
    this.#scheduleEmit();
    void this.#watchdog.tick([...this.#runtimes.values()].every((rt) => now - rt.attemptAt < STUCK_MS));
  }

  // ---------- Zuordnung ----------

  #parentOf(rt: Runtime): string | null {
    if (rt.record.type !== 'docker' || rt.record.parent === 'none') return null;
    const candidates = [...this.#runtimes.values()].filter((r) => r.record.type === 'proxmox').flatMap((r) => [...r.items.values()]);
    if (rt.record.parent !== 'auto') return candidates.some((i) => i.key === rt.record.parent) ? rt.record.parent : null;
    const address = new URL(rt.record.addresses[0]!.url).hostname;
    return findParent([...rt.ips, address], candidates);
  }

  /** Status samt Web-Prüfung. Schweigen zählt erst, wenn die Adresse schon einmal geantwortet hat. */
  #live(rt: Runtime, item: RawItem): { status: ItemStatus; state: string } {
    if (rt.status !== 'ok') return { status: 'unknown', state: item.state };
    const probe = item.status === 'ok' ? this.#prober.get(item.key) : null;
    // Gerade gestartet und noch stumm: weder Ausfall noch Entwarnung
    if (probe?.status === 'pending' && probe.detail !== null) return { status: 'starting', state: 'starting' };
    return probe?.status === 'fail' && probe.everOk ? { status: 'down', state: 'no-response' } : { status: item.status, state: item.state };
  }

  #links(): RawItem[] {
    return this.#layout.links.map((link) => {
      const probe = this.#prober.get(LINK + link.id);
      const [status, state] = !probe ? ['starting', 'unchecked'] as const : probe.status === 'pending' ? ['starting', 'checking'] as const
        : probe.status === 'ok' ? ['ok', 'reachable'] as const : ['down', 'no-response'] as const;
      return { key: LINK + link.id, kind: 'link', name: link.name, status, state };
    });
  }

  // ---------- Alarme ----------

  #alertNodes(): { nodes: AlertNode[]; subjects: Map<string, Subject> } {
    const nodes: AlertNode[] = [];
    const subjects = new Map<string, Subject>();
    const paused = new Map<string, boolean>();
    const all = this.#monitoring.maintenanceUntil(null) !== null;
    const diskOn = this.#monitoring.options.disk.enabled;

    const add = (node: Omit<AlertNode, 'muted'>, muted: boolean, ownPause: boolean, subject: Omit<Subject, 'silent'>) => {
      // Wartung gilt auch für alles, was auf dem Host läuft.
      const isPaused = ownPause || (node.parent !== null && paused.get(node.parent) === true);
      paused.set(node.key, isPaused);
      nodes.push({ ...node, muted: muted || isPaused });
      subjects.set(node.key, { ...subject, silent: muted ? 'stumm' : isPaused ? 'Wartung' : null });
    };

    const sorted = [...this.#runtimes.values()].sort((a, b) => Number(a.record.type === 'docker') - Number(b.record.type === 'docker'));
    for (const rt of sorted) {
      const own = hostKey(rt.record.id);
      add({ key: own, parent: this.#parentOf(rt), status: rt.status === 'ok' ? 'ok' : rt.status === 'connecting' ? 'starting' : 'down' },
        rt.record.muted, all || this.#monitoring.maintenanceUntil(rt.record.id) !== null,
        { title: rt.record.name, kind: 'Host', host: null, cause: rt.error ?? 'nicht erreichbar', important: true });
      for (const item of rt.items.values()) {
        const prefs = this.#prefs.get(item.key);
        const { status, state } = this.#live(rt, item);
        const title = prefs?.name ?? friendlyName(item);
        const host = item.kind === 'node' ? null : rt.record.name;
        const muted = prefs?.muted === 1;
        add({
          key: item.key, status, exempt: item.container?.oneoff ?? false, parent: item.guest ? `p${rt.record.id}/node/${item.guest.node}` : own,
        }, muted, false, { title, kind: kindName(item), host, cause: causeText(state), important: item.kind === 'node' || prefs?.important === 1 });

        const { disk, maxDisk } = item.metrics ?? {};
        if (!diskOn || !disk || !maxDisk) continue;
        const key = item.key + DISK;
        const full = this.#monitoring.isDiskFull(disk, maxDisk, this.#alerts.get(key)?.downSince != null);
        const percent = `${Math.round((disk / maxDisk) * 100)} %`;
        add({ key, parent: item.key, status: status !== 'ok' ? 'unknown' : full ? 'down' : 'ok', always: true }, muted, false,
          { title, kind: 'Speicherplatz', host, cause: `Speicher zu ${percent} voll`, important: prefs?.important === 1, disk: percent });
      }
    }
    for (const link of this.#links()) {
      const prefs = this.#prefs.get(link.key);
      add({ key: link.key, parent: null, status: link.status }, prefs?.muted === 1, all,
        { title: link.name, kind: 'Link', host: null, cause: causeText(link.state), important: prefs?.important === 1 });
    }
    return { nodes, subjects };
  }

  #checkAlerts(): void {
    const { nodes, subjects } = this.#alertNodes();
    const now = Date.now();
    const quiet = isQuiet(this.#monitoring.options.quiet, new Date(now));
    const events = evaluate(now, nodes, this.#alerts, { delayMs: this.#config.alertDelayMs, recoverMs: this.#config.recoverMs });
    for (const event of events) {
      const { key } = event;
      if (event.type === 'end') {
        this.#history.close(key, event.until, event.reason === 'stopped' ? 'von dir gestoppt' : 'nicht mehr vorhanden');
        continue;
      }
      const subject = subjects.get(key)!;
      if (event.type === 'up') {
        this.#history.close(key, event.until);
      } else if (event.log) {
        const { title, kind, host, cause, silent } = subject;
        this.#history.open({ key, title, kind, host, cause, startedAt: event.since, silent });
      } else {
        this.#history.unsilence(key);
      }
      if (!event.notify) continue;
      if (quiet && !subject.important) {
        // Auch ohne Nachricht merken: Nach der Ruhezeit kommt alles gesammelt.
        if (this.#notifier.ready) this.#history.hold(key);
        continue;
      }
      const message = this.#describe(event, subject, nodes);
      log.info(`Meldung: ${message.title}`);
      this.#notifier.enqueue(message);
    }
    if (!quiet && this.#history.hasHeld) {
      const message = digest(this.#history.takeHeld());
      log.info(`Meldung: ${message.title}`);
      this.#notifier.enqueue(message);
    }
    this.#saveAlerts();
    void this.#notifier.flush();
  }

  #describe(event: Extract<AlertEvent, { type: 'up' | 'down' }>, { title, kind, host, cause, disk }: Subject, nodes: AlertNode[]): Message {
    const where = host ? ` auf ${host}` : '';
    const time = new Date(event.since).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
    if (disk) {
      return event.type === 'up'
        ? { title: `${title}: wieder genug Platz`, priority: 3, tags: ['white_check_mark'], message: `${title}${where} ist jetzt zu ${disk} belegt.` }
        : { title: `${title}: Speicher zu ${disk} voll`, priority: 4, tags: ['warning'], message: `${title}${where} ist zu ${disk} belegt. Warnschwelle: ${this.#monitoring.options.disk.percent} %.` };
    }
    if (event.type === 'up') {
      return {
        title: `${title} läuft wieder`, priority: 3, tags: ['white_check_mark'],
        message: `${kind} ${title}${where} ist wieder da. Ausfall: ${duration(event.until - event.since)} (seit ${time} Uhr).`,
      };
    }
    const affected = { container: 0, guest: 0 };
    const below = new Set([event.key]);
    for (const n of nodes) {
      if (!n.parent || !below.has(n.parent) || n.key.endsWith(DISK)) continue;
      below.add(n.key);
      if (n.key.startsWith('d')) affected.container++;
      else if (n.key.includes('/guest/')) affected.guest++;
    }
    const parts = [
      affected.guest ? plural(affected.guest, 'LXC/VM', 'LXCs/VMs') : '', affected.container ? plural(affected.container, 'Container', 'Container') : '',
    ].filter(Boolean);
    return {
      title: kind === 'Host' ? `${title} nicht erreichbar` : `${title} ausgefallen`,
      priority: kind === 'Host' || kind === 'Node' ? 5 : 4, tags: ['rotating_light'],
      message: `${kind} ${title}${where}: ${cause}. Seit ${time} Uhr.${parts.length ? ` Betrifft ${parts.join(' und ')}.` : ''}`,
    };
  }

  history(): HistoryEntry[] { return this.#history.list(); }

  #saveAlerts(): void {
    for (const [key, state] of this.#alerts) {
      const json = JSON.stringify(state);
      if (this.#savedAlerts.get(key) === json) continue;
      this.#db.prepare('INSERT INTO alert_states (key, json) VALUES (?,?) ON CONFLICT (key) DO UPDATE SET json=excluded.json').run(key, json);
      this.#savedAlerts.set(key, json);
    }
    for (const key of this.#savedAlerts.keys()) {
      if (this.#alerts.has(key)) continue;
      this.#db.prepare('DELETE FROM alert_states WHERE key = ?').run(key);
      this.#savedAlerts.delete(key);
    }
  }

  // ---------- Ansicht ----------

  #find(key: string): { rt: Runtime; item: RawItem } | null {
    for (const rt of this.#runtimes.values()) {
      const item = rt.items.get(key);
      if (item) return { rt, item };
    }
    return null;
  }

  #protectedReason(item: RawItem): string | null {
    if (item.kind === 'node') return 'Nodes lassen sich hier nicht schalten.';
    if (item.kind === 'storage' || item.kind === 'link') return 'Hier gibt es nichts zu schalten.';
    if (!item.container) return null;
    if (this.#ownHostname.length >= 12 && item.container.id.startsWith(this.#ownHostname)) {
      return 'Das ist das Dashboard selbst. Es kann sich nicht selbst beenden.';
    }
    return /socket-proxy/.test(item.container.image) ? 'Über diesen Socket-Proxy läuft die Verbindung zum Host. Bitte direkt am Host schalten.' : null;
  }

  #itemView(rt: Runtime | null, item: RawItem, dockerParents: Set<string>): ItemView {
    const prefs = this.#prefs.get(item.key);
    const link = rt ? null : this.#layout.links.find((l) => LINK + l.id === item.key)!;
    const displayName = prefs?.name ?? friendlyName(item);
    const suggestions = rt ? this.#suggestions(rt, item) : [];
    const alert = this.#alerts.get(item.key);
    return {
      ...item, ...(rt ? this.#live(rt, item) : {}), hostId: rt?.record.id ?? 0, displayName,
      staleAt: !rt || rt.status === 'ok' ? item.staleAt ?? null : item.staleAt ?? rt.lastDataAt,
      icon: this.#icons.resolve(item, prefs?.icon ?? null, displayName),
      url: link ? link.url : this.#urlOf(rt!, item, prefs),
      urlSource: link ? 'custom' : prefs?.url != null ? (prefs.url ? 'custom' : 'none') : 'auto',
      urlSuggestions: suggestions,
      visible: prefs?.visible != null ? prefs.visible === 1 : visibleByDefault(item, dockerParents.has(item.key)),
      favorite: prefs?.favorite === 1, muted: prefs?.muted === 1, important: prefs?.important === 1,
      groupId: prefs?.group_id ?? null, position: prefs?.position ?? null,
      probe: this.#prober.get(item.key), diskFull: this.#monitoring.options.disk.enabled && this.#alerts.get(item.key + DISK)?.downSince != null,
      custom: {
        name: link?.name ?? prefs?.name ?? null, icon: prefs?.icon ?? null, url: link?.url ?? prefs?.url ?? null,
        visible: prefs?.visible != null ? prefs.visible === 1 : null, probe: prefs?.probe != null ? prefs.probe === 1 : null,
      },
      selfStopped: (alert?.selfStopped ?? 'no') !== 'no', downSince: alert?.downSince ?? null,
      protectedReason: this.#protectedReason(item),
    };
  }

  state(): FullState {
    const state: FullState = { hosts: {}, items: {}, jobs: {}, groups: {}, meta: this.#meta() };
    const parents = new Map([...this.#runtimes.values()].map((rt) => [rt.record.id, this.#parentOf(rt)]));
    const dockerParents = new Set([...parents.values()].filter((p) => p !== null));
    for (const rt of this.#runtimes.values()) {
      const r = rt.record;
      state.hosts[r.id] = {
        id: r.id, type: r.type, name: r.name, addresses: r.addresses, tokenId: r.tokenId, hasSecret: r.sealedSecret !== null,
        actionsEnabled: r.actionsEnabled, muted: r.muted, status: rt.status, error: rt.error, lastDataAt: rt.lastDataAt,
        unreachableSince: rt.unreachableSince, version: rt.version, clusterName: rt.clusterName,
        parentMode: r.parent === 'auto' || r.parent === 'none' ? r.parent : 'manual', parentKey: parents.get(r.id) ?? null,
        maintenanceUntil: this.#monitoring.maintenanceUntil(r.id), statsAvailable: rt.statsAvailable,
      } satisfies HostView;
      for (const item of rt.items.values()) state.items[item.key] = this.#itemView(rt, item, dockerParents);
    }
    for (const link of this.#links()) state.items[link.key] = this.#itemView(null, link, dockerParents);
    for (const group of this.#layout.groups) state.groups[group.id] = group;
    for (const { finishedAt: _, ...job } of this.#jobs.values()) state.jobs[job.id] = job;
    return state;
  }

  #meta(): Meta {
    return {
      demo: this.#config.demo, alertDelaySeconds: this.#config.alertDelayMs / 1000,
      ntfyReady: this.#notifier.ready, ntfyError: this.#notifier.lastError,
      watchdogError: this.#watchdog.settings.error, maintenanceUntil: this.#monitoring.maintenanceUntil(null), historyRevision: this.#history.revision,
    };
  }

  /** Meldet nur, was sich geändert hat. Gibt den aktuellen Gesamtstand zurück. */
  subscribe(listener: (patch: StatePatch) => void): { state: FullState; unsubscribe: () => void } {
    this.#emit();
    this.#listeners.add(listener);
    // Die Auslastung der Container wird nur gelesen, solange jemand zusieht.
    if (this.#listeners.size === 1) for (const rt of this.#runtimes.values()) if (rt.record.type === 'docker') void this.#poll(rt);
    return { state: this.state(), unsubscribe: () => this.#listeners.delete(listener) };
  }

  #scheduleEmit(): void {
    if (this.#stopped) return;
    this.#emitTimer ??= setTimeout(() => { this.#emitTimer = null; this.#emit(); }, 100);
  }

  #emit(): void {
    // Eine Aktion kann noch enden, wenn die Datenbank schon geschlossen ist.
    if (this.#stopped) return;
    if (this.#emitTimer) { clearTimeout(this.#emitTimer); this.#emitTimer = null; }
    const state = this.state();
    const patch: StatePatch = {};
    for (const section of SECTIONS) {
      const sent = this.#sent[section];
      const changes: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(state[section])) {
        const json = JSON.stringify(value);
        if (sent.get(key) !== json) { sent.set(key, json); changes[key] = value; }
      }
      for (const key of sent.keys()) if (!(key in state[section])) { sent.delete(key); changes[key] = null; }
      if (Object.keys(changes).length) (patch as Record<string, unknown>)[section] = changes;
    }
    const meta = JSON.stringify(state.meta);
    if (meta !== this.#sentMeta) { this.#sentMeta = meta; patch.meta = state.meta; }
    if (Object.keys(patch).length) for (const listener of this.#listeners) listener(patch);
  }

  // ---------- Bedienung ----------

  #prefsFor(key: string): Prefs {
    const found = this.#find(key);
    const link = this.#layout.links.find((l) => LINK + l.id === key);
    if (!found && !link) throw new InputError('Dieses Objekt gibt es nicht mehr.');
    const source_name = found?.item.name ?? link!.name;
    return {
      ...(this.#prefs.get(key) ?? {
        key, host_id: found?.rt.record.id ?? null, name: null, icon: null, url: null, visible: null, favorite: 0, muted: 0,
        important: 0, probe: null, group_id: null, position: null,
      }), source_name,
    };
  }

  #storePrefs(next: Prefs): void {
    this.#db.prepare(`INSERT INTO prefs (key, host_id, source_name, name, icon, url, visible, favorite, muted, important, probe, group_id, position)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT (key) DO UPDATE SET source_name=excluded.source_name, name=excluded.name, icon=excluded.icon,
      url=excluded.url, visible=excluded.visible, favorite=excluded.favorite, muted=excluded.muted, important=excluded.important,
      probe=excluded.probe, group_id=excluded.group_id, position=excluded.position`)
      .run(next.key, next.host_id, next.source_name, next.name, next.icon, next.url, next.visible, next.favorite, next.muted,
        next.important, next.probe, next.group_id, next.position);
    this.#prefs.set(next.key, next);
  }

  setPrefs(key: string, patch: PrefsPatch): void {
    const next = this.#prefsFor(key);
    if (patch.icon !== undefined) {
      const icon = patch.icon?.trim() || null;
      if (icon && !(/^text:.{1,16}$/u.test(icon) || (icon.startsWith('brand:') && this.#icons.has(icon.slice(6))))) throw new InputError('Dieses Icon gibt es nicht.');
      next.icon = icon;
    }
    if (patch.groupId !== undefined) { this.#checkGroup(patch.groupId); next.group_id = patch.groupId; next.position = null; }
    if (key.startsWith(LINK)) {
      // Name und Adresse gehören bei eigenen Links zum Link selbst.
      if (patch.name !== undefined || patch.url !== undefined) {
        this.#layout.updateLink(Number(key.slice(LINK.length)), { ...(patch.name !== undefined ? { name: patch.name } : {}), ...(patch.url !== undefined ? { url: patch.url } : {}) });
      }
    } else {
      if (patch.name !== undefined) next.name = patch.name?.trim().slice(0, 60) || null;
      if (patch.url !== undefined) {
        // null = Vorschlag verwenden, '' = bewusst kein Link
        if (patch.url) {
          const url = cleanUrl(patch.url.slice(0, 2000));
          if (!url) throw new InputError('Der Link muss eine gültige http- oder https-Adresse sein.');
          next.url = url;
        } else {
          next.url = patch.url;
        }
      }
    }
    if (patch.visible !== undefined) next.visible = patch.visible === null ? null : Number(patch.visible);
    if (patch.probe !== undefined) next.probe = patch.probe === null ? null : Number(patch.probe);
    if (patch.favorite !== undefined) next.favorite = Number(patch.favorite);
    if (patch.muted !== undefined) next.muted = Number(patch.muted);
    if (patch.important !== undefined) next.important = Number(patch.important);
    this.#storePrefs(next);
    this.#refresh();
    this.#emit();
  }

  #checkGroup(id: number | null): void {
    if (id !== null && !this.#layout.groups.some((g) => g.id === id)) throw new InputError('Diese Gruppe gibt es nicht mehr.');
  }

  /** Neue Reihenfolge eines Abschnitts; hineingezogene Dienste gehören danach dazu. */
  arrange({ section, keys }: LayoutInput): void {
    if (section !== 'favorites') this.#checkGroup(section);
    const all = keys.map((key) => this.#prefsFor(key));
    transaction(this.#db, () => all.forEach((prefs, i) => this.#storePrefs({
      ...prefs, position: i, ...(section === 'favorites' ? { favorite: 1 } : { favorite: 0, group_id: section }),
    })));
    this.#emit();
  }

  addGroup(name: unknown): number { const id = this.#layout.addGroup(name); this.#emit(); return id; }
  renameGroup(id: number, name: unknown): void { this.#layout.renameGroup(id, name); this.#emit(); }
  orderGroups(ids: unknown): void { this.#layout.orderGroups(ids); this.#emit(); }
  removeGroup(id: number): void {
    this.#layout.removeGroup(id);
    for (const prefs of this.#prefs.values()) if (prefs.group_id === id) prefs.group_id = null;
    this.#emit();
  }

  addLink(name: unknown, url: unknown): string {
    const key = LINK + this.#layout.addLink(name, url);
    this.#refresh();
    this.#emit();
    return key;
  }
  removeLink(id: number): void {
    const key = LINK + id;
    this.#layout.removeLink(id);
    this.#db.prepare('DELETE FROM prefs WHERE key = ?').run(key);
    this.#prefs.delete(key);
    this.#prober.forget((k) => k === key);
    this.#dropAlerts((k) => k === key, 'Link entfernt');
    this.#emit();
  }

  #dropAlerts(matches: (key: string) => boolean, reason: string): void {
    this.#history.closePrefix(matches, Date.now(), reason);
    for (const key of this.#alerts.keys()) if (matches(key)) this.#alerts.delete(key);
    this.#saveAlerts();
  }

  setMaintenance(hostId: number | null, until: number | null): void {
    if (hostId !== null && !this.#runtimes.has(hostId)) throw new InputError('Diesen Host gibt es nicht mehr.');
    this.#monitoring.setMaintenance(hostId, until);
    log.info(until ? 'Wartung begonnen, Alarme pausieren' : 'Wartung beendet');
    this.#checkAlerts();
    this.#emit();
  }

  /** Nach geänderten Alarm-Einstellungen sofort neu bewerten. */
  reevaluate(): void {
    if (!this.#monitoring.options.disk.enabled) this.#dropAlerts((key) => key.endsWith(DISK), 'Warnung ausgeschaltet');
    this.#checkAlerts();
    this.#emit();
  }

  act(key: string, action: Action): number {
    const found = this.#find(key);
    if (!found) throw new InputError('Dieses Objekt gibt es nicht mehr.');
    const { rt, item } = found;
    if (!rt.record.actionsEnabled) throw new InputError(`Aktionen sind für "${rt.record.name}" ausgeschaltet (Einstellungen → Hosts).`);
    const reason = this.#protectedReason(item);
    if (reason) throw new InputError(reason);
    if (rt.status !== 'ok' || item.status === 'unknown') throw new InputError('Der Host ist gerade nicht erreichbar.');
    if ([...this.#jobs.values()].some((j) => j.key === key && j.status === 'running')) throw new InputError('Hier läuft bereits eine Aktion.');

    const label = this.#prefs.get(key)?.name ?? friendlyName(item);
    const job: JobView & { finishedAt: number | null } = {
      id: this.#nextJob++, key, label, action, status: 'running', message: null, startedAt: Date.now(), finishedAt: null,
    };
    this.#jobs.set(job.id, job);
    let alert = this.#alerts.get(key);
    if (!alert) this.#alerts.set(key, alert = newAlertState());
    const wasExpected = alert.expected;
    if (action === 'stop') beginStop(alert); else resumeWatch(alert);
    this.#saveAlerts();
    this.#emit();
    log.info(`Aktion: ${ACTION_WORDS[action]} ${item.name} auf ${rt.record.name}`);

    void rt.source.act(item, action).then(
      () => {
        job.status = 'ok';
        if (action === 'stop') finishStop(alert, Date.now());
      },
      (err: unknown) => {
        job.status = 'error';
        job.message = toHostError(err).message;
        if (action === 'stop' && wasExpected) resumeWatch(alert);
        if (action === 'stop' && !wasExpected) alert.selfStopped = 'no';
        log.warn(`Aktion fehlgeschlagen: ${ACTION_WORDS[action]} ${item.name} (${job.message})`);
      },
    ).then(async () => {
      job.finishedAt = Date.now();
      // Eine vor Abschluss begonnene Abfrage kann noch den alten Zustand liefern, deshalb danach eine frische.
      if (rt.polling) await rt.polling;
      await this.#poll(rt);
      this.#emit();
    });
    return job.id;
  }

  saveHost(input: HostInput): number {
    const before = input.id ? this.#store.get(input.id) : null;
    const id = this.#store.save(input);
    const record = this.#store.get(id)!;
    const rt = this.#runtimes.get(id);
    // Nur bei geänderter Verbindung neu aufbauen; Umbenennen o. Ä. soll den Status nicht flackern lassen.
    const connection = (h: HostRecord | null) => JSON.stringify([h?.addresses, h?.tokenId]);
    if (rt && connection(before) === connection(record) && !input.secret) {
      rt.record = record;
    } else {
      if (rt) { this.#saveSnapshot(rt, true); this.#close(rt); }
      this.#open(record);
    }
    this.#checkAlerts();
    this.#emit();
    return id;
  }

  removeHost(id: number): void {
    const rt = this.#runtimes.get(id);
    if (!rt) throw new InputError('Diesen Host gibt es nicht mehr.');
    this.#close(rt);
    this.#runtimes.delete(id);
    this.#store.remove(id);
    this.#monitoring.setMaintenance(id, null);
    const belongs = (key: string) => key === hostKey(id) || key.startsWith(`p${id}/`) || key.startsWith(`d${id}/`);
    for (const key of this.#prefs.keys()) if (belongs(key)) this.#prefs.delete(key);
    this.#prober.forget(belongs);
    this.#dropAlerts(belongs, 'Host entfernt');
    this.#emit();
  }

  async testHost(input: HostInput): Promise<TestResult> {
    const { record, secret, existing } = this.#store.validate(input);
    const source = createSource(record.type, {
      hostId: existing?.id ?? 0, addresses: record.addresses, tokenId: record.tokenId, secret, timeoutMs: this.#config.timeoutMs,
    });
    try {
      const result = await source.test();
      if (record.actionsEnabled && result.canAct === false) {
        result.warnings.push(record.type === 'proxmox'
          ? 'Aktionen sind aktiviert, aber dem Token fehlt VM.PowerMgmt.' : 'Aktionen sind aktiviert, aber der Socket-Proxy erlaubt nur Lesen.');
      }
      return result;
    } finally {
      source.close();
    }
  }

  /** Für Tests: sofort alle Hosts abfragen. */
  async pollAll(): Promise<void> {
    await Promise.all([...this.#runtimes.values()].map(async (rt) => { if (rt.polling) await rt.polling; await this.#poll(rt); }));
  }
}
