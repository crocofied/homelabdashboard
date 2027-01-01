import { DatabaseSync } from 'node:sqlite';
import type { Config } from '../src/server/config.ts';
import { SecretBox } from '../src/server/crypto.ts';
import { openDb } from '../src/server/db.ts';
import { DEMO_FINGERPRINT } from '../src/server/demo/cert.ts';
import { DemoWorld, DEMO_SECRET, DEMO_TOKEN_ID } from '../src/server/demo/world.ts';
import { setDialer } from '../src/server/http.ts';
import { Hub } from '../src/server/hub.ts';
import { IconStore } from '../src/server/icons.ts';
import { Layout } from '../src/server/layout.ts';
import { Monitoring } from '../src/server/monitoring.ts';
import { Notifier } from '../src/server/ntfy.ts';
import { Watchdog } from '../src/server/watchdog.ts';
import type { HostInput, ItemView } from '../src/shared/types.ts';

export const KEY = 'test-schluessel-0123456789-0123456789';
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function until(check: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Nicht eingetreten: ${what}`);
    await sleep(15);
  }
}

export const testConfig = (patch: Partial<Config> = {}): Config => ({
  demo: true, dataDir: '', listenHost: '127.0.0.1', port: 0, secretKey: KEY,
  pollMs: 40, timeoutMs: 250, alertDelayMs: 300, recoverMs: 80, probeMs: 40, pingMs: 40, ...patch,
});

export const pveInput = (ips = ['100.64.0.11'], patch: Partial<HostInput> = {}): HostInput => ({
  type: 'proxmox', name: 'heimnetz', addresses: ips.map((ip) => ({ url: `https://${ip}:8006`, fingerprint: DEMO_FINGERPRINT })),
  tokenId: DEMO_TOKEN_ID, secret: DEMO_SECRET, ...patch,
});
export const dockerInput = (ip: string, name: string, patch: Partial<HostInput> = {}): HostInput => ({
  type: 'docker', name, addresses: [{ url: `http://${ip}:2375`, fingerprint: null }], ...patch,
});

export interface Lab {
  world: DemoWorld; db: DatabaseSync; hub: Hub; notifier: Notifier; icons: IconStore; monitoring: Monitoring; watchdog: Watchdog;
  item(name: string): ItemView;
  /** Hub beenden und mit derselben Datenbank neu starten */
  restart(): Promise<void>;
  close(): Promise<void>;
}

export async function lab(hosts: HostInput[], config: Partial<Config> = {}): Promise<Lab> {
  const world = new DemoWorld();
  world.lagMs = 0;
  world.actionMs = 20;
  await world.start();
  setDialer(world.dial);
  const db = openDb(':memory:');
  const box = new SecretBox(KEY);
  const icons = new IconStore();
  const notifier = new Notifier(db, box);
  notifier.save({ enabled: true, server: 'http://100.64.0.99', topic: 'test' });
  const watchdog = new Watchdog(db, box, testConfig(config).pingMs);
  let monitoring!: Monitoring;
  // Alles, was Zustand aus der Datenbank liest, entsteht bei jedem Neustart neu.
  const make = () => {
    monitoring = new Monitoring(db);
    return new Hub({ db, config: testConfig(config), box, icons, notifier, monitoring, layout: new Layout(db), watchdog });
  };
  const result: Lab = {
    world, db, notifier, icons, watchdog, hub: make(),
    get monitoring() { return monitoring; },
    item(name) {
      const found = Object.values(result.hub.state().items).find((i) => i.name === name);
      if (!found) throw new Error(`Objekt ${name} fehlt`);
      return found;
    },
    async restart() { await result.hub.stop(); result.hub = make(); result.hub.start(); },
    async close() { await result.hub.stop(); await world.stop(); setDialer(null); db.close(); },
  };
  result.hub.start();
  for (const host of hosts) result.hub.saveHost(host);
  await result.hub.pollAll();
  return result;
}
