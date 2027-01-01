import type { FullState, HostView, ItemView, LayoutInput } from '../shared/types.ts';
import { byName, statusText, tone, type Tone } from './format.ts';

export type SectionId = LayoutInput['section'];
export interface Section { id: SectionId; title: string; items: ItemView[] }

const byPlace = (a: ItemView, b: ItemView): number => (a.position ?? Infinity) === (b.position ?? Infinity) ? byName(a, b) : (a.position ?? Infinity) - (b.position ?? Infinity);

export const servicesOf = (state: FullState): ItemView[] => Object.values(state.items).filter((i) => i.kind === 'guest' || i.kind === 'container' || i.kind === 'link');

export function sectionsOf(state: FullState, items: ItemView[]): Section[] {
  const sorted = [...items].sort(byPlace);
  const rest = sorted.filter((i) => !i.favorite);
  const groups = Object.values(state.groups).sort((a, b) => a.position - b.position || a.id - b.id);
  return [
    { id: 'favorites', title: 'Favoriten', items: sorted.filter((i) => i.favorite) },
    ...groups.map((g) => ({ id: g.id, title: g.name, items: rest.filter((i) => i.groupId === g.id) })),
    { id: null, title: groups.length ? 'Weitere Dienste' : 'Alle Dienste', items: rest.filter((i) => i.groupId === null) },
  ];
}

/** Alles, was gerade Aufmerksamkeit braucht. Liegt die Ursache darüber (z. B. LXC aus), reicht deren Eintrag. */
export function problemsOf(state: FullState): { hosts: HostView[]; broken: ItemView[]; full: ItemView[]; count: number } {
  const items = Object.values(state.items);
  const hosts = Object.values(state.hosts).filter((h) => h.status === 'unreachable' && (!h.parentKey || state.items[h.parentKey]?.status === 'ok'));
  const broken = items.filter((i) => tone(i, state.hosts[i.hostId]) === 'problem').sort(byName);
  const full = items.filter((i) => i.diskFull).sort(byName);
  return { hosts, broken, full, count: hosts.length + broken.length + full.length };
}

export interface Machine { key: string; name: string; cpu: number | null; tone: Tone; text: string }

/** Proxmox-Nodes und eigenständige Docker-Hosts. Docker in einem LXC zählt schon beim Node mit. */
export function machinesOf(state: FullState): Machine[] {
  const items = Object.values(state.items);
  const nodes = items.filter((i) => i.kind === 'node').map((i) => ({ key: i.key, name: i.displayName, cpu: i.metrics?.cpu ?? null, tone: tone(i, state.hosts[i.hostId]), text: statusText(i, state.hosts[i.hostId]) }));
  const docker = Object.values(state.hosts).filter((h) => h.type === 'docker' && !h.parentKey).map((h): Machine => {
    const loads = items.flatMap((i) => (i.hostId === h.id && i.metrics?.cpu != null ? [i.metrics.cpu] : []));
    return {
      key: `host:${h.id}`, name: h.name, cpu: loads.length ? loads.reduce((a, b) => a + b, 0) : null,
      tone: h.status === 'ok' ? 'ok' : h.status === 'connecting' ? 'busy' : 'lost', text: h.status === 'connecting' ? 'Verbinde …' : 'Nicht erreichbar',
    };
  });
  return [...nodes, ...docker].sort((a, b) => a.name.localeCompare(b.name, 'de', { numeric: true }));
}
