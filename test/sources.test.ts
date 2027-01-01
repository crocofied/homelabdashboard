import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import { DEMO_FINGERPRINT } from '../src/server/demo/cert.ts';
import { DemoWorld, DEMO_SECRET, DEMO_TOKEN_ID } from '../src/server/demo/world.ts';
import { HostError, setDialer } from '../src/server/http.ts';
import { DockerSource, mapContainers } from '../src/server/sources/docker.ts';
import { ProxmoxSource } from '../src/server/sources/proxmox.ts';

let world: DemoWorld;
before(async () => { world = new DemoWorld(); world.lagMs = 0; world.actionMs = 20; await world.start(); setDialer(world.dial); });
after(async () => { await world.stop(); setDialer(null); });
beforeEach(() => { world.tokenValid = true; world.tokenRights = 'full'; for (const n of world.nodes) n.online = true; world.requests = []; });

const pve = (patch: { fingerprint?: string | null; secret?: string; ips?: string[] } = {}) => new ProxmoxSource({
  hostId: 1, tokenId: DEMO_TOKEN_ID, secret: patch.secret ?? DEMO_SECRET, timeoutMs: 300,
  addresses: (patch.ips ?? ['100.64.0.11']).map((ip) => ({ url: `https://${ip}:8006`, fingerprint: patch.fingerprint === undefined ? DEMO_FINGERPRINT : patch.fingerprint })),
});
const docker = (url: string, timeoutMs = 300) => new DockerSource({ hostId: 2, addresses: [{ url, fingerprint: null }], tokenId: null, secret: null, timeoutMs });
const fails = (code: string) => (err: unknown) => err instanceof HostError && err.code === code && !err.message.includes(DEMO_SECRET);

test('Proxmox: Nodes, LXCs und VMs mit allen Werten', async () => {
  const { items, clusterName, version } = await pve().poll([]);
  assert.equal(clusterName, 'heimnetz');
  assert.equal(version, '9.1.4');
  assert.deepEqual(items.filter((i) => i.kind === 'node').map((i) => i.name), ['pve1', 'pve2']);
  const lxc = items.find((i) => i.key === 'p1/guest/101')!;
  assert.deepEqual(lxc.guest, { vmid: 101, type: 'lxc', node: 'pve1', ips: ['192.168.1.21', '100.64.0.21'] });
  for (const value of Object.values(lxc.metrics!)) assert.equal(typeof value, 'number');
  const vm = items.find((i) => i.name === 'homeassistant')!;
  assert.deepEqual(vm.guest!.ips, ['192.168.1.10', '100.64.0.10']);
  assert.equal(vm.metrics!.disk, null, 'VM-Belegung ist unbekannt, nicht 0');
  assert.equal(items.find((i) => i.name === 'windows-test')!.status, 'down');
  assert.ok(!items.some((i) => i.name === 'debian-vorlage'), 'Vorlagen werden ausgeblendet');
});

test('Proxmox: falscher Token', async () => {
  await assert.rejects(pve({ secret: 'ganz-falsches-secret' }).poll([]), fails('auth'));
});

test('Proxmox: gültiger Token ohne Rechte ist ein Fehler, kein leeres Homelab', async () => {
  world.tokenRights = 'none';
  await assert.rejects(pve().poll([]), fails('permission'));
  const result = await pve().test();
  assert.equal(result.ok, false);
  assert.match(result.summary, /Leserechte fehlen/);
});

test('Proxmox: ohne Fingerprint wird ein selbstsigniertes Zertifikat abgelehnt, der Token bleibt hier', async () => {
  await assert.rejects(pve({ fingerprint: null }).poll([]), fails('tls'));
  const result = await pve({ fingerprint: null }).test();
  assert.equal(result.addresses[0]!.seenFingerprint, DEMO_FINGERPRINT);
  assert.deepEqual(world.requests, []);
});

test('Proxmox: falscher Fingerprint – keine einzige Anfrage kommt an', async () => {
  await assert.rejects(pve({ fingerprint: 'AA:'.repeat(31) + 'AA' }).poll([]), fails('tls'));
  assert.deepEqual(world.requests, []);
});

test('Proxmox: Cluster-Adresse fällt aus, die nächste übernimmt', async () => {
  const source = pve({ ips: ['100.64.0.11', '100.64.0.12'] });
  await source.poll([]);
  world.nodes[0]!.online = false;
  const { items } = await source.poll([]);
  assert.equal(items.find((i) => i.name === 'pve1')!.status, 'down');
  assert.equal(items.find((i) => i.name === 'docker-media')!.status, 'unknown');
  assert.equal(items.find((i) => i.name === 'docker-apps')!.status, 'ok');
});

test('Proxmox: Aktionen warten auf die Aufgabe und melden fehlende Rechte', async () => {
  const source = pve();
  const item = (await source.poll([])).items.find((i) => i.name === 'pihole')!;
  await source.act(item, 'stop');
  assert.ok(world.requests.includes('POST /nodes/pve1/lxc/102/status/shutdown forceStop=1&timeout=120'));
  assert.equal((await source.poll([])).items.find((i) => i.name === 'pihole')!.status, 'down');
  await source.act(item, 'start');
  await source.act(item, 'restart');
  assert.equal((await source.poll([])).items.find((i) => i.name === 'pihole')!.status, 'ok');
  world.tokenRights = 'readonly';
  await assert.rejects(source.act(item, 'stop'), /VM\.PowerMgmt/);
  assert.equal((await source.test()).canAct, false);
});

test('Docker: Container mit Health, Ports und Compose-Projekt', async () => {
  const { items, version } = await docker('http://100.64.0.21:2375').poll();
  assert.equal(version, '29.1.3');
  const jellyfin = items.find((i) => i.container!.service === 'jellyfin')!;
  assert.equal(jellyfin.key, 'd2/c/media/jellyfin/1');
  assert.equal(jellyfin.container!.health, 'healthy');
  assert.deepEqual(jellyfin.container!.ports, [{ ip: '0.0.0.0', publicPort: 8096, privatePort: 8096, proto: 'tcp' }], 'IPv4 und IPv6 zusammengefasst');
});

test('Docker: Zeitüberschreitung bricht pünktlich ab', async () => {
  world.dockers[0]!.mode = 'hang';
  const start = Date.now();
  await assert.rejects(docker('http://100.64.0.21:2375', 200).poll(), fails('timeout'));
  assert.ok(Date.now() - start < 1_000);
  world.dockers[0]!.mode = 'ok';
});

test('Docker: nichts am Port, falscher Dienst, Proxy verweigert', async () => {
  await assert.rejects(docker('http://100.64.0.77:2375').poll(), fails('refused'));
  let answer: (res: http.ServerResponse) => void = (res) => res.end('<html>');
  const server = http.createServer((_, res) => answer(res));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await assert.rejects(docker(url).poll(), fails('protocol'));
  answer = (res) => res.end('{"kein":"array"}');
  await assert.rejects(docker(url).poll(), fails('protocol'));
  answer = (res) => { res.writeHead(403); res.end(); };
  await assert.rejects(docker(url).poll(), fails('permission'));
  // Gegenstelle schließt Leerlauf-Verbindungen: Die nächste Abfrage darf deshalb nicht scheitern.
  answer = (res) => { res.end('[]'); setTimeout(() => res.socket?.destroy(), 5); };
  const source = docker(url);
  for (let i = 0; i < 5; i++) { await source.poll(); await new Promise((r) => setTimeout(r, 4 + i)); }
  server.close(); server.closeAllConnections();
});

test('Docker: Nur-Lesen-Proxy wird erkannt', async () => {
  assert.equal((await docker('http://100.64.0.31:2375').test()).canAct, false);
  assert.equal((await docker('http://100.64.0.21:2375').test()).canAct, true);
  const source = docker('http://100.64.0.31:2375');
  await assert.rejects(source.act((await source.poll()).items[0]!, 'stop'), /mit-aktionen/);
});

test('Docker: gleicher Schlüssel nach Neuerstellung, doppelte Einträge während des Wechsels', () => {
  const labels = { 'com.docker.compose.project': 'p', 'com.docker.compose.service': 's', 'com.docker.compose.container-number': '1', 'com.docker.compose.oneoff': 'False' };
  const c = (Id: string, State: string, Created: number, extra = {}) => ({ Id, Names: [`/${Id}`], Image: 'x', State, Status: '', Created, Labels: labels, ...extra });
  const both = mapContainers(1, [c('neu', 'created', 2), c('alt', 'running', 1)]);
  assert.deepEqual(both.map((i) => [i.key, i.container!.id]), [['d1/c/p/s/1', 'alt']]);
  assert.equal(mapContainers(1, [c('alt', 'exited', 1), c('neu', 'exited', 2)])[0]!.container!.id, 'neu');
  const run = c('einmalig', 'running', 3, { Labels: { ...labels, 'com.docker.compose.oneoff': 'True' } });
  assert.equal(mapContainers(1, [c('alt', 'running', 1), run]).length, 2);
});

test('Docker: Zustände', () => {
  const state = (State: string, Status: string, Health?: object) => mapContainers(1, [{ Id: 'a', Names: ['/a'], Image: 'x', State, Status, ...(Health ? { Health } : {}) }])[0]!;
  assert.deepEqual([state('running', 'Up 1 hour').status, state('running', 'Up 1 hour (unhealthy)').status], ['ok', 'down']);
  assert.equal(state('running', 'Up 2 seconds (health: starting)').status, 'starting');
  assert.equal(state('running', 'Up 2 seconds', { Status: 'unhealthy' }).status, 'down');
  for (const s of ['exited', 'paused', 'restarting', 'dead', 'created']) assert.equal(state(s, '').status, 'down');
});
