import type { HostView, ItemView } from '../shared/types.ts';

export type Tone = 'ok' | 'problem' | 'off' | 'busy' | 'lost';

const STATES: Record<string, string> = {
  running: 'Läuft', online: 'Online', offline: 'Offline', stopped: 'Gestoppt', exited: 'Gestoppt', paused: 'Pausiert', suspended: 'Pausiert',
  restarting: 'Startet ständig neu', dead: 'Abgestürzt', created: 'Nicht gestartet', removing: 'Wird entfernt', unhealthy: 'Fehlerhaft',
  starting: 'Startet', backup: 'Wird gesichert', available: 'Verfügbar',
  'no-response': 'Antwortet nicht', reachable: 'Erreichbar', unchecked: 'Nicht geprüft', checking: 'Wird geprüft',
};
const BROKEN = new Set(['unhealthy', 'restarting', 'dead', 'offline']);

/** Gestoppt ist nur dann ein Problem, wenn es vorher lief und niemand es über das Dashboard gestoppt hat. */
export function tone(item: ItemView, host: HostView | undefined): Tone {
  if (host?.status === 'connecting') return 'busy';
  if (item.status === 'unknown') return 'lost';
  if (item.status === 'ok') return 'ok';
  if (item.state === 'unchecked') return 'off';
  if (item.status === 'starting') return 'busy';
  return !item.selfStopped && (item.downSince !== null || BROKEN.has(item.state)) ? 'problem' : 'off';
}

export function statusText(item: ItemView, host: HostView | undefined): string {
  if (host?.status === 'connecting') return 'Verbinde …';
  if (item.status === 'unknown') return 'Nicht erreichbar';
  if (item.status === 'down' && item.selfStopped) return 'Von dir gestoppt';
  if (item.state === 'unknown') return 'Unbekannt';
  return STATES[item.state] ?? item.state;
}
export const lastState = (item: ItemView): string => STATES[item.state] ?? item.state;

export const kindLabel = (item: ItemView): string =>
  item.kind === 'node' ? 'Node' : item.kind === 'storage' ? 'Speicher' : item.kind === 'link' ? 'Eigener Link' : item.guest ? (item.guest.type === 'lxc' ? 'LXC' : 'VM') : 'Container';

export function clock(ms: number | null | undefined): string {
  if (!ms) return 'nie';
  const date = new Date(ms);
  const time = date.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
  return date.toDateString() === new Date().toDateString()
    ? `${time} Uhr` : `${date.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit' })} ${time} Uhr`;
}

export function bytes(n: number | null): string {
  if (n === null) return '–';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toLocaleString('de-DE', { maximumFractionDigits: n < 10 && i > 1 ? 1 : 0 })} ${units[i]}`;
}

export function uptime(seconds: number | null | undefined): string {
  if (!seconds) return '–';
  const d = Math.floor(seconds / 86_400), h = Math.floor(seconds / 3600) % 24, m = Math.floor(seconds / 60) % 60;
  return d ? `${d} ${d === 1 ? 'Tag' : 'Tage'}` : h ? `${h} Std. ${m} Min.` : `${m} Min.`;
}

/** Dauer eines Ausfalls */
export function span(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  return minutes < 1 ? `${Math.max(1, Math.round(ms / 1000))} Sek.` : minutes < 60 ? `${minutes} Min.` : uptime(ms / 1000);
}

/** Ein Programm auf 4 Kernen kann 400 % belegen; hier zählt der Anteil am ganzen Host. */
export const percent = (share: number | null): string => share === null ? '–' : `${(share * 100).toLocaleString('de-DE', { maximumFractionDigits: share < 0.1 ? 1 : 0 })} %`;

export const byName = (a: ItemView, b: ItemView): number => a.displayName.localeCompare(b.displayName, 'de', { numeric: true, sensitivity: 'base' });
export const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
