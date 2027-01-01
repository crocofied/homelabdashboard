// Packt alle Markenlogos aus "simple-icons" in eine Datei, damit das Dashboard keine fremden Server braucht.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

interface Entry { title: string; slug: string; hex: string; aliases?: { aka?: string[] } }
const root = new URL('../node_modules/simple-icons/', import.meta.url);
const entries = JSON.parse(readFileSync(new URL('data/simple-icons.json', root), 'utf8')) as Entry[];

const out: Record<string, [title: string, hex: string, path: string, aka: string]> = {};
for (const { title, slug, hex, aliases } of entries) {
  const path = /<path d="([^"]+)"/.exec(readFileSync(new URL(`icons/${slug}.svg`, root), 'utf8'))?.[1];
  if (path) out[slug] = [title, hex, path, (aliases?.aka ?? []).join(' ')];
}
const dist = new URL('../dist/', import.meta.url);
mkdirSync(dist, { recursive: true });
writeFileSync(new URL('icons.json', dist), JSON.stringify(out));
console.log(`${Object.keys(out).length} Icons nach dist/icons.json geschrieben`);
