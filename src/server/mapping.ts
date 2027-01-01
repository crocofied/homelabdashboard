import { lookup } from 'node:dns/promises';
import net from 'node:net';
import type { RawItem } from '../shared/types.ts';

/** Findet den LXC, die VM oder den Node mit einer der IPs. Mehrdeutig = keine Zuordnung. */
export function findParent(ips: string[], items: Iterable<RawItem>): string | null {
  const wanted = new Set(ips.map((ip) => ip.toLowerCase()));
  const matches = [...items].filter((i) => (i.guest?.ips ?? i.nodeIps ?? []).some((ip) => wanted.has(ip)));
  if (matches.length <= 1) return matches[0]?.key ?? null;
  // Ein gestoppter Gast kann eine inzwischen neu vergebene DHCP-Adresse behalten haben.
  const running = matches.filter((i) => i.status === 'ok');
  return running.length === 1 ? running[0]!.key : null;
}

/** Löst Hostnamen (z. B. MagicDNS) auf. Der letzte Erfolg bleibt gültig, wenn DNS gerade ausfällt. */
export class Resolver {
  #cache = new Map<string, { ips: string[]; at: number }>();

  async resolve(host: string): Promise<string[]> {
    const name = host.replace(/^\[|\]$/g, '');
    if (net.isIP(name)) return [name.toLowerCase()];
    const cached = this.#cache.get(name);
    if (cached && Date.now() - cached.at < 5 * 60_000) return cached.ips;
    try {
      const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 2_000).unref());
      const ips = (await Promise.race([lookup(name, { all: true }), timeout])).map((r) => r.address);
      this.#cache.set(name, { ips, at: Date.now() });
      return ips;
    } catch {
      return cached?.ips ?? [];
    }
  }
}
