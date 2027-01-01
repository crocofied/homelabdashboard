import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { loadConfig } from '../src/server/config.ts';
import { hashPassword, SecretBox, verifyPassword } from '../src/server/crypto.ts';
import { openDb, Settings } from '../src/server/db.ts';
import { normalizeAddress } from '../src/server/hosts.ts';
import { normalizeFingerprint } from '../src/server/http.ts';
import { friendlyName } from '../src/server/icons.ts';
import { cleanUrl, suggestLinks } from '../src/server/links.ts';
import { findParent } from '../src/server/mapping.ts';
import { configIps, usableIps } from '../src/server/sources/proxmox.ts';
import type { RawItem } from '../src/shared/types.ts';
import { KEY } from './helpers.ts';

const port = (publicPort: number, privatePort: number, ip = '0.0.0.0', proto = 'tcp') => ({ publicPort, privatePort, ip, proto });

test('Tokens: verschlüsselt, an Zweck und Schlüssel gebunden', () => {
  const box = new SecretBox(KEY);
  const sealed = box.seal('geheim', 'host:1');
  assert.ok(!sealed.includes('geheim'));
  assert.notEqual(sealed, box.seal('geheim', 'host:1'));
  assert.equal(box.open(sealed, 'host:1'), 'geheim');
  assert.equal(box.open(sealed, 'host:2'), null);
  assert.equal(new SecretBox(`${KEY}x`).open(sealed, 'host:1'), null);
  assert.equal(box.open('kaputt', 'host:1'), null);
});

test('Passwort: gesalzener Hash', async () => {
  const hash = await hashPassword('richtig-langes-passwort');
  assert.match(hash, /^scrypt\$65536\$8\$1\$/);
  assert.equal(await verifyPassword('richtig-langes-passwort', hash), true);
  assert.equal(await verifyPassword('falsch', hash), false);
});

test('Konfiguration: nie an alle Netze, Schlüssel ist Pflicht', () => {
  for (const BIND_IP of ['0.0.0.0', '', '::']) assert.throws(() => loadConfig({ SECRET_KEY: KEY, BIND_IP }), /Tailscale-IP/);
  assert.throws(() => loadConfig({}), /SECRET_KEY/);
  assert.throws(() => loadConfig({ SECRET_KEY: 'kurz' }), /SECRET_KEY/);
  const config = loadConfig({ SECRET_KEY: KEY, BIND_IP: '100.64.0.1' });
  assert.equal(config.alertDelayMs, 120_000);
  assert.equal(config.listenHost, '127.0.0.1');
});

test('Links: aus veröffentlichten Ports', () => {
  assert.deepEqual(suggestLinks([port(8096, 8096)], '100.64.0.21'), ['http://100.64.0.21:8096']);
  assert.deepEqual(suggestLinks([port(80, 80), port(81, 81), port(443, 443)], 'nas'), ['http://nas', 'https://nas', 'http://nas:81']);
  assert.deepEqual(suggestLinks([port(9443, 9443), port(5432, 5432), port(53, 53, '0.0.0.0', 'udp')], 'h'), ['https://h:9443']);
  assert.deepEqual(suggestLinks([port(9090, 9090, '127.0.0.1')], 'h'), [], 'nur lokal gebundene Ports sind nicht erreichbar');
  assert.deepEqual(suggestLinks([port(3000, 3000, '100.64.0.9')], 'h'), ['http://100.64.0.9:3000']);
  assert.deepEqual(suggestLinks([port(3000, 3000)], 'fd7a::1'), ['http://[fd7a::1]:3000']);
});

test('Links: kein Skript über eigene Adressen', () => {
  assert.equal(cleanUrl('javascript://x/%0aalert(1)'), null);
  assert.equal(cleanUrl('javascript:alert(1)'), null);
  assert.equal(cleanUrl('data:text/html,x'), null);
  assert.equal(cleanUrl('jellyfin.example.ts.net/web/'), 'http://jellyfin.example.ts.net/web/');
  assert.equal(cleanUrl('https://a.b:8443'), 'https://a.b:8443');
});

test('Adressen und Fingerprints normalisieren', () => {
  assert.equal(normalizeAddress('proxmox', 'pve1'), 'https://pve1:8006');
  assert.equal(normalizeAddress('proxmox', 'https://pve.example.org:443/'), 'https://pve.example.org:443');
  assert.equal(normalizeAddress('docker', ' 100.64.0.21 '), 'http://100.64.0.21:2375');
  assert.equal(normalizeAddress('docker', 'http://[fd7a::1]:2375/x'), 'http://[fd7a::1]:2375');
  assert.throws(() => normalizeAddress('proxmox', 'http://pve1:8006'), /https/);
  assert.throws(() => normalizeAddress('docker', 'http://a:b@c'), /Zugangsdaten/);
  const hex = 'ab'.repeat(32);
  assert.equal(normalizeFingerprint(hex), normalizeFingerprint(`SHA256:${hex.match(/../g)!.join(':').toUpperCase()}`));
  assert.equal(normalizeFingerprint('ab:cd'), null);
});

test('Anzeigename: Dienst statt projekt-dienst-1', () => {
  const name = (n: string, project: string | null, service: string | null) => friendlyName({
    key: '', kind: 'container', name: n, status: 'ok', state: '',
    container: { id: '', image: '', health: null, statusText: '', ports: [], project, service, oneoff: false },
  });
  assert.equal(name('media-jellyfin-1', 'media', 'jellyfin'), 'jellyfin');
  assert.equal(name('media_jellyfin_2', 'media', 'jellyfin'), 'jellyfin 2');
  assert.equal(name('immich-server-1', 'immich', 'server'), 'immich server');
  assert.equal(name('blog-postgres-1', 'blog', 'postgres'), 'blog postgres');
  assert.equal(name('socket-proxy-socket-proxy-1', 'socket-proxy', 'socket-proxy'), 'socket-proxy');
  assert.equal(name('eigener-name', 'media', 'jellyfin'), 'eigener-name');
  assert.equal(name('einzeln', null, null), 'einzeln');
});

test('IPs: interne Docker-Netze zählen nicht', () => {
  assert.deepEqual(usableIps([
    { name: 'lo', inet: '127.0.0.1/8' }, { name: 'docker0', inet: '172.17.0.1/16' }, { name: 'br-abc', inet: '172.18.0.1/16' },
    { name: 'eth0', inet: '192.168.1.5/24', inet6: 'fe80::1/64' }, { name: 'tailscale0', 'ip-addresses': [{ 'ip-address': '100.64.0.5' }] },
  ]), ['192.168.1.5', '100.64.0.5']);
  assert.deepEqual(configIps({ net0: 'name=eth0,bridge=vmbr0,gw=192.168.1.1,ip=192.168.1.7/24', net1: 'name=eth1,ip=dhcp', memory: 512 }), ['192.168.1.7']);
});

test('Zuordnung: eindeutig, sonst gar nicht', () => {
  const guest = (vmid: number, ips: string[], status: RawItem['status'] = 'ok'): RawItem => ({
    key: `p1/guest/${vmid}`, kind: 'guest', name: `g${vmid}`, status, state: '', guest: { vmid, type: 'lxc', node: 'n', ips },
  });
  assert.equal(findParent(['10.0.0.1'], [guest(1, ['10.0.0.1']), guest(2, ['10.0.0.2'])]), 'p1/guest/1');
  assert.equal(findParent(['10.0.0.1'], [guest(1, ['10.0.0.1']), guest(2, ['10.0.0.1'])]), null);
  assert.equal(findParent(['10.0.0.1'], [guest(1, ['10.0.0.1'], 'down'), guest(2, ['10.0.0.1'])]), 'p1/guest/2');
  assert.equal(findParent(['10.0.0.9'], [guest(1, ['10.0.0.1'])]), null);
});

const dir = mkdtempSync(join(tmpdir(), 'homelab-test-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const cli = (args: string[], input?: Buffer) =>
  spawnSync(process.execPath, ['src/server/cli.ts', ...args], { env: { ...process.env, DATA_DIR: dir }, input, maxBuffer: 1e8 });

test('Backup im laufenden Betrieb, Wiederherstellung und Passwort zurücksetzen', () => {
  const file = join(dir, 'homelab.db');
  const db = openDb(file); // bleibt offen, wie beim laufenden Dashboard
  new Settings(db).set('password', 'hash');
  new Settings(db).set('probe', 'alt');
  const backup = cli(['backup']);
  assert.equal(backup.status, 0, backup.stderr.toString());
  new Settings(db).set('probe', 'neu');
  db.close();

  const bad = cli(['restore'], Buffer.from('das ist keine Datenbank'));
  assert.equal(bad.status, 1);
  assert.match(bad.stderr.toString(), /nichts verändert/);

  assert.equal(cli(['restore'], backup.stdout).status, 0);
  const restored = openDb(file);
  assert.equal(new Settings(restored).get('probe'), 'alt');
  restored.close();
  assert.equal(cli(['reset-password']).status, 0);
  const reset = openDb(file);
  assert.equal(new Settings(reset).get('password'), null);
  reset.close();
});

test('compose-Dateien: Ports nur an die Tailscale-IP', () => {
  for (const file of ['compose.yaml', 'socket-proxy/nur-lesen/compose.yaml', 'socket-proxy/mit-aktionen/compose.yaml']) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    const ports = [...text.matchAll(/ports:\n\s+- "([^"]+)"/g)].map((m) => m[1]!);
    assert.equal(ports.length, 1, file);
    assert.match(ports[0]!, /^\$\{TAILSCALE_IP:\?/, file);
    assert.ok(!/- "?\d+:\d+/.test(text), file);
  }
});

test('Keine Zugangsdaten im ausgelieferten Code der Oberfläche', { skip: spawnSync('test', ['-d', 'dist/web']).status !== 0 }, () => {
  const out = execFileSync('sh', ['-c', 'cat dist/web/assets/*.js']).toString();
  assert.ok(!/PVEAPIToken|BEGIN PRIVATE KEY|demo0000-1111/.test(out));
});
