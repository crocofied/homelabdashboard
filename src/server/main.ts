import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { getConnInfo } from '@hono/node-server/conninfo';
import { createApp } from './app.ts';
import { Auth } from './auth.ts';
import { loadConfig, type Config } from './config.ts';
import { SecretBox } from './crypto.ts';
import { openDb } from './db.ts';
import { HostStore } from './hosts.ts';
import { setDialer } from './http.ts';
import { Hub } from './hub.ts';
import { IconStore } from './icons.ts';
import { Layout } from './layout.ts';
import { log } from './log.ts';
import { Monitoring } from './monitoring.ts';
import { Notifier } from './ntfy.ts';
import { Passkeys } from './passkeys.ts';
import { Watchdog } from './watchdog.ts';

let config: Config;
try {
  config = loadConfig();
} catch (err) {
  log.error(`Konfiguration: ${(err as Error).message}`);
  process.exit(1);
}

// Eigene Datei für die Demo, damit echte Daten unberührt bleiben.
const db = openDb(join(config.dataDir, config.demo ? 'demo.db' : 'homelab.db'));
const box = new SecretBox(config.secretKey);
const notifier = new Notifier(db, box);
const icons = new IconStore();
const monitoring = new Monitoring(db);
const layout = new Layout(db);
const watchdog = new Watchdog(db, box, config.pingMs);
const hub = new Hub({ db, config, box, icons, notifier, monitoring, layout, watchdog });

let demo: import('./demo/world.ts').DemoWorld | null = null;
if (config.demo) {
  const { DemoWorld } = await import('./demo/world.ts');
  const { seedDemo } = await import('./demo/seed.ts');
  demo = new DemoWorld();
  await demo.start();
  setDialer(demo.dial);
  seedDemo(new HostStore(db, box), notifier, layout, watchdog);
  log.info('Demo-Modus: alle Hosts sind simuliert, ntfy-Nachrichten landen in der Demo-Steuerung');
}

hub.start();
const app = createApp({
  auth: new Auth(db), hub, notifier, monitoring, watchdog, passkeys: new Passkeys(db), icons, demo,
  clientAddress: (c) => getConnInfo(c).remote.address ?? 'unbekannt',
});
const server = serve({ fetch: app.fetch, hostname: config.listenHost, port: config.port }, (info) => {
  log.info(`Homelab-Zentrale läuft auf http://${config.listenHost}:${info.port}`);
});

server.on('error', (err: NodeJS.ErrnoException) => {
  log.error(err.code === 'EADDRINUSE' ? `Port ${config.port} ist schon belegt. Anderen Port mit PORT=… wählen.` : `Server: ${err.message}`);
  process.exit(1);
});

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info('Wird beendet');
  await hub.stop();
  await demo?.stop();
  server.close();
  db.close();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
