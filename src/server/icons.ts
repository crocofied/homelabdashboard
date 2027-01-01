import { existsSync, readFileSync } from 'node:fs';
import type { IconRef, RawItem } from '../shared/types.ts';

type IconData = Record<string, [title: string, hex: string, path: string, aka: string]>;

const ALIASES: Record<string, string> = {
  postgres: 'postgresql', mongo: 'mongodb', hass: 'homeassistant', haos: 'homeassistant', homeassistantcore: 'homeassistant',
  nginxproxymanager: 'nginxproxymanager', npm: 'nginxproxymanager', traefik: 'traefikproxy', mosquitto: 'eclipsemosquitto',
  paperless: 'paperlessngx', paperlessngx: 'paperlessngx', adguardhome: 'adguard', wgeasy: 'wireguard', unifi: 'ubiquiti',
  unificontroller: 'ubiquiti', unifinetworkapplication: 'ubiquiti', zigbee2mqtt: 'zigbee2mqtt', pbs: 'proxmox',
  actualserver: 'actualbudget', cadvisor: 'google', dockersocketproxy: 'docker', socketproxy: 'docker',
};
const GENERIC = new Set([
  'server', 'app', 'web', 'api', 'db', 'database', 'docker', 'linux', 'proxy', 'main', 'core', 'service', 'backend', 'frontend',
  'worker', 'test', 'node', 'host', 'home', 'media', 'apps', 'data', 'backup', 'files', 'library', 'stack', 'container', 'machine',
]);

const normalize = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, '');

export class IconStore {
  #data: IconData = {};

  constructor(file: URL = new URL('../../dist/icons.json', import.meta.url)) {
    if (existsSync(file)) this.#data = JSON.parse(readFileSync(file, 'utf8')) as IconData;
  }

  has(slug: string): boolean { return Object.hasOwn(this.#data, slug); }

  #find(text: string): string | null {
    const slug = normalize(text);
    if (slug.length < 2 || GENERIC.has(slug)) return null;
    const alias = ALIASES[slug];
    if (alias && this.has(alias)) return alias;
    return this.has(slug) ? slug : null;
  }

  #auto(item: RawItem): string | null {
    if (item.kind === 'node') return this.#find('proxmox');
    if (item.kind === 'storage') return null;
    const candidates: string[] = [];
    if (item.container) {
      const path = item.container.image.split('@')[0]!.replace(/:[^/:]*$/, '').split('/');
      candidates.push(path.at(-1) ?? '', item.container.service ?? '', item.name, path.length > 1 ? path.at(-2)! : '');
    } else {
      candidates.push(item.name);
    }
    for (const text of [...candidates]) candidates.push(...text.split(/[-_.\s]+/).filter((t) => t.length >= 4));
    for (const text of candidates) {
      const slug = this.#find(text);
      if (slug) return slug;
    }
    return null;
  }

  /** custom: "brand:<slug>" oder "text:<Emoji/Kürzel>", null = automatisch */
  resolve(item: RawItem, custom: string | null, displayName: string): IconRef {
    if (custom?.startsWith('text:')) return { kind: 'text', value: custom.slice(5) };
    const slug = custom?.startsWith('brand:') && this.has(custom.slice(6)) ? custom.slice(6) : this.#auto(item);
    if (slug) return { kind: 'brand', value: slug, color: this.#data[slug]![1] };
    return { kind: 'text', value: displayName.replace(/[^\p{L}\p{N}]/gu, '').slice(0, 2).toUpperCase() || '?' };
  }

  search(query: string, limit = 40): { slug: string; title: string; color: string }[] {
    const q = normalize(query);
    if (!q) return [];
    return Object.entries(this.#data)
      .map(([slug, [title, color, , aka]]) => {
        const score = slug === q ? 0 : slug.startsWith(q) ? 1 : slug.includes(q) ? 2 : normalize(aka).includes(q) ? 3 : 9;
        return { slug, title, color, score };
      })
      .filter((e) => e.score < 9)
      .sort((a, b) => a.score - b.score || a.slug.length - b.slug.length)
      .slice(0, limit)
      .map(({ slug, title, color }) => ({ slug, title, color }));
  }

  svg(slug: string): string | null {
    if (!this.has(slug)) return null;
    const [, hex, path] = this.#data[slug]!;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="${contrast(hex)}"><path d="${path}"/></svg>`;
  }
}

/** Helle Markenfarben bekommen ein dunkles Logo. */
function contrast(hex: string): string {
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.6 ? '#10161d' : '#ffffff';
}

/** Compose nennt Container "projekt-dienst-1". Angezeigt wird der Dienst; nichtssagende Namen bekommen das Projekt davor. */
export function friendlyName(item: RawItem): string {
  const { project, service, oneoff } = item.container ?? {};
  if (!project || !service || oneoff) return item.name;
  const match = /^(.+)[-_](\d+)$/.exec(item.name);
  if (!match || (match[1] !== `${project}-${service}` && match[1] !== `${project}_${service}`)) return item.name;
  const base = service !== project && (GENERIC.has(normalize(service)) || HELPERS.test(service.toLowerCase())) ? `${project} ${service}` : service;
  return match[2] === '1' ? base : `${base} ${match[2]}`;
}

const HELPERS = /(^|\/)(postgres|postgresql|mariadb|mysql|mongo|redis|valkey|memcached|dragonfly|keydb|docker-socket-proxy|socket-proxy|watchtower|cloudflared|pgvecto-rs|pgvector|tika|gotenberg)([:@-]|$)/;

/** Hilfscontainer wie Datenbanken stehen standardmäßig nicht auf der Startseite – Ausfälle werden trotzdem gemeldet. */
export function visibleByDefault(item: RawItem, hostsDocker: boolean): boolean {
  if (item.kind === 'node' || item.kind === 'storage' || hostsDocker) return false;
  if (!item.container) return true;
  return !item.container.oneoff && !HELPERS.test(item.container.image.toLowerCase());
}
