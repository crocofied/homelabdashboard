import type { HostStore } from '../hosts.ts';
import type { Layout } from '../layout.ts';
import type { Notifier } from '../ntfy.ts';
import type { Watchdog } from '../watchdog.ts';
import { DEMO_FINGERPRINT } from './cert.ts';
import { DEMO_SECRET, DEMO_TOKEN_ID } from './world.ts';

/** Trägt die simulierten Hosts beim ersten Demo-Start ein. */
export function seedDemo(store: HostStore, notifier: Notifier, layout: Layout, watchdog: Watchdog): void {
  if (store.list().length) return;
  const pve = (ip: string) => ({ url: `https://${ip}:8006`, fingerprint: DEMO_FINGERPRINT });
  const docker = (ip: string) => [{ url: `http://${ip}:2375`, fingerprint: null }];
  store.save({
    type: 'proxmox', name: 'Proxmox', addresses: [pve('100.64.0.11'), pve('100.64.0.12')],
    tokenId: DEMO_TOKEN_ID, secret: DEMO_SECRET, actionsEnabled: true,
  });
  store.save({ type: 'proxmox', name: 'mini', addresses: [pve('100.64.0.13')], tokenId: DEMO_TOKEN_ID, secret: DEMO_SECRET });
  store.save({ type: 'docker', name: 'docker-media', addresses: docker('100.64.0.21'), actionsEnabled: true });
  store.save({ type: 'docker', name: 'docker-apps', addresses: docker('100.64.0.22'), actionsEnabled: true });
  store.save({ type: 'docker', name: 'raspberrypi', addresses: docker('100.64.0.31') });
  layout.addGroup('Medien');
  layout.addGroup('Smarthome');
  layout.addLink('Router', 'http://100.64.0.1');
  watchdog.save({ enabled: true, url: 'http://100.64.0.98/ping/demo' });
  notifier.save({ enabled: true, server: 'http://100.64.0.99', topic: 'homelab-demo' });
}
