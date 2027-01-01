import type { DatabaseSync } from 'node:sqlite';
import type { HistoryEntry, MonitoringSettings } from '../shared/types.ts';
import { Settings } from './db.ts';
import { InputError } from './hosts.ts';
import type { Message } from './ntfy.ts';

const DEFAULTS: MonitoringSettings = {
  disk: { enabled: true, percent: 90 },
  quiet: { enabled: false, from: '22:00', to: '07:00' },
};
/** Erst deutlich unter der Schwelle entwarnen, sonst pendelt die Meldung hin und her. */
const DISK_HYSTERESIS = 0.03;
const MAX_MAINTENANCE_MS = 7 * 24 * 3600_000;

const minutes = (time: string): number => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

export function isQuiet(quiet: MonitoringSettings['quiet'], date: Date): boolean {
  if (!quiet.enabled) return false;
  const now = date.getHours() * 60 + date.getMinutes();
  const from = minutes(quiet.from);
  const to = minutes(quiet.to);
  return from < to ? now >= from && now < to : now >= from || now < to;
}

interface Maintenance { all: number | null; hosts: Record<string, number> }

/** Warnschwelle, Ruhezeit und Wartung */
export class Monitoring {
  #settings: Settings;
  #options: MonitoringSettings;
  #maintenance: Maintenance;

  constructor(db: DatabaseSync) {
    this.#settings = new Settings(db);
    this.#options = { ...DEFAULTS, ...(JSON.parse(this.#settings.get('monitoring') ?? '{}') as Partial<MonitoringSettings>) };
    this.#maintenance = JSON.parse(this.#settings.get('maintenance') ?? '{"all":null,"hosts":{}}') as Maintenance;
  }

  get options(): MonitoringSettings { return this.#options; }

  save(input: MonitoringSettings): void {
    const { disk, quiet } = input;
    if (!Number.isInteger(disk?.percent) || disk.percent < 50 || disk.percent > 99) throw new InputError('Die Schwelle muss zwischen 50 und 99 Prozent liegen.');
    for (const time of [quiet?.from, quiet?.to]) {
      if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new InputError('Bitte Uhrzeiten im Format HH:MM angeben.');
    }
    if (quiet.enabled && quiet.from === quiet.to) throw new InputError('Beginn und Ende der Ruhezeit sind gleich.');
    this.#options = {
      disk: { enabled: disk.enabled === true, percent: disk.percent }, quiet: { enabled: quiet.enabled === true, from: quiet.from, to: quiet.to },
    };
    this.#settings.set('monitoring', JSON.stringify(this.#options));
  }

  isDiskFull(used: number, total: number, wasFull: boolean): boolean {
    const limit = this.#options.disk.percent / 100 - (wasFull ? DISK_HYSTERESIS : 0);
    return total > 0 && used / total >= limit;
  }

  /** hostId null = alles; until null = beenden */
  setMaintenance(hostId: number | null, until: number | null, now = Date.now()): void {
    if (until !== null && (!Number.isFinite(until) || until <= now || until > now + MAX_MAINTENANCE_MS)) throw new InputError('Eine Wartung dauert höchstens 7 Tage.');
    if (hostId === null) this.#maintenance.all = until;
    else if (until === null) delete this.#maintenance.hosts[hostId];
    else this.#maintenance.hosts[hostId] = until;
    this.#settings.set('maintenance', JSON.stringify(this.#maintenance));
  }

  maintenanceUntil(hostId: number | null, now = Date.now()): number | null {
    const until = hostId === null ? this.#maintenance.all : this.#maintenance.hosts[hostId] ?? null;
    return until !== null && until > now ? until : null;
  }
}

const MAX_LINES = 20;
const time = (ms: number): string => new Date(ms).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });

/** Sammelmeldung nach der Ruhezeit */
export function digest(entries: HistoryEntry[]): Message {
  const lines = entries.slice(0, MAX_LINES).map((e) => (e.endedAt === null
    ? `• ${e.title}: ${e.cause}, seit ${time(e.startedAt)} Uhr, dauert an`
    : `• ${e.title}: ${time(e.startedAt)} bis ${time(e.endedAt)} Uhr, ${e.endReason ?? 'läuft wieder'}`));
  if (entries.length > MAX_LINES) lines.push(`… und ${entries.length - MAX_LINES} weitere, siehe Verlauf`);
  const open = entries.filter((e) => e.endedAt === null).length;
  return {
    title: `Ruhezeit: ${entries.length} ${entries.length === 1 ? 'Ausfall' : 'Ausfälle'}, ${open ? `${open} davon ${open === 1 ? 'dauert' : 'dauern'} an` : 'alles läuft wieder'}`,
    message: lines.join('\n'), priority: open ? 4 : 3, tags: [open ? 'rotating_light' : 'sunrise'],
  };
}
