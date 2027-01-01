import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { StatePatch } from '../src/shared/types.ts';
import { dockerInput, lab, pveInput, sleep, until, type Lab } from './helpers.ts';

let l: Lab;
afterEach(() => l.close());
const titles = () => l.world.messages.map((m) => m.title);
const media = (patch = {}) => dockerInput('100.64.0.21', 'docker-media', patch);
const apps = (patch = {}) => dockerInput('100.64.0.22', 'docker-apps', patch);
const host = (name: string) => Object.values(l.hub.state().hosts).find((h) => h.name === name)!;

test('Zuordnung per IP, manuelle Korrektur und eigenständig', async () => {
  l = await lab([pveInput(['100.64.0.11'])]);
  l.hub.saveHost(media()); l.hub.saveHost(dockerInput('100.64.0.31', 'raspi'));
  await l.hub.pollAll();
  assert.equal(host('docker-media').parentKey, 'p1/guest/101');
  assert.equal(host('raspi').parentKey, null);
  assert.equal(l.item('docker-media').visible, false, 'LXC mit Docker ist Infrastruktur, keine Kachel');
  l.hub.saveHost({ ...media({ id: 2, parent: 'p1/guest/110' }) });
  assert.deepEqual([host('docker-media').parentKey, host('docker-media').parentMode], ['p1/guest/110', 'manual']);
  l.hub.saveHost({ ...media({ id: 2, parent: 'none' }) });
  assert.equal(host('docker-media').parentKey, null);
  l.hub.saveHost({ ...media({ id: 2, parent: 'auto' }) });
  assert.equal(host('docker-media').parentKey, 'p1/guest/101');
});

test('Hängender Host blockiert andere nicht und heißt "nicht erreichbar", nicht "gestoppt"', async () => {
  l = await lab([media(), apps()], { timeoutMs: 1_500 });
  const before = host('docker-media').lastDataAt!;
  l.world.dockers[0]!.mode = 'hang';
  l.world.setContainer('monitoring-grafana-1', { state: 'exited' });
  await until(() => l.item('monitoring-grafana-1').status === 'down', 'docker-apps wird weiter aktualisiert', 800);
  await until(() => host('docker-media').status === 'unreachable', 'docker-media nicht erreichbar');
  const jellyfin = l.item('media-jellyfin-1');
  assert.equal(jellyfin.status, 'unknown');
  assert.equal(jellyfin.state, 'running', 'letzter bekannter Zustand bleibt sichtbar');
  assert.ok(jellyfin.staleAt! >= before && jellyfin.staleAt! <= Date.now());
});

test('Anpassungen überstehen Neuerstellung, Neustart und vorübergehendes Löschen', async () => {
  l = await lab([dockerInput('100.64.0.31', 'raspi'), media()]);
  const key = l.item('media-jellyfin-1').key;
  assert.equal(l.item('media-jellyfin-1').url, 'http://100.64.0.21:8096');
  l.hub.setPrefs(key, { name: 'Filme', icon: 'text:🎬', url: 'https://filme.example.org', favorite: true, visible: false, muted: true });
  const oldId = l.item('media-jellyfin-1').container!.id;
  l.world.recreate('media-jellyfin-1');
  await l.hub.pollAll();
  const check = () => {
    const i = l.item('media-jellyfin-1');
    assert.deepEqual([i.displayName, i.icon.value, i.url, i.favorite, i.visible, i.muted], ['Filme', '🎬', 'https://filme.example.org', true, false, true]);
  };
  assert.notEqual(l.item('media-jellyfin-1').container!.id, oldId);
  check();
  await l.restart(); await l.hub.pollAll(); check();

  const all = l.world.dockers[0]!.containers;
  l.world.dockers[0]!.containers = all.filter((c) => c.name !== 'media-jellyfin-1');
  await l.hub.pollAll();
  assert.throws(() => l.item('media-jellyfin-1'), 'gelöschter Container verschwindet');
  l.world.dockers[0]!.containers = all;
  await l.hub.pollAll(); check();
  l.hub.setPrefs(key, { url: '' });
  assert.deepEqual([l.item('media-jellyfin-1').url, l.item('media-jellyfin-1').urlSource], [null, 'none']);
  l.hub.setPrefs(key, { url: null });
  assert.equal(l.item('media-jellyfin-1').url, 'http://100.64.0.21:8096');
  assert.throws(() => l.hub.setPrefs(key, { url: 'javascript:alert(1)' }));

  // uptime-kuma zieht von "docker run" zu Compose um
  l.hub.setPrefs(l.item('uptime-kuma').key, { name: 'Wächter' });
  l.world.setContainer('uptime-kuma', { project: 'kuma', service: 'app' });
  await l.hub.pollAll();
  assert.equal(l.item('uptime-kuma').key, 'd1/c/kuma/app/1');
  assert.equal(l.item('uptime-kuma').displayName, 'Wächter');
});

test('Neue Container erscheinen automatisch, live als Änderung', async () => {
  l = await lab([dockerInput('100.64.0.31', 'raspi')]);
  const patches: StatePatch[] = [];
  l.hub.subscribe((p) => patches.push(p));
  l.world.trigger('add');
  await until(() => patches.some((p) => Object.keys(p.items ?? {}).includes('d1/n/homarr-test-1')), 'Änderung für neuen Container');
  l.world.trigger('remove');
  await until(() => patches.some((p) => p.items?.['d1/n/uptime-kuma'] === null), 'Änderung für gelöschten Container');
  await sleep(600);
  assert.deepEqual(titles(), [], 'Löschen ist kein Ausfall');
});

test('Aktionen: nur wenn aktiviert, mit Ergebnis', async () => {
  l = await lab([apps()]);
  const key = l.item('monitoring-grafana-1').key;
  assert.throws(() => l.hub.act(key, 'stop'), /ausgeschaltet/);
  l.hub.saveHost(apps({ id: 1, actionsEnabled: true }));
  const job = l.hub.act(key, 'stop');
  assert.throws(() => l.hub.act(key, 'start'), /läuft bereits/);
  await until(() => l.hub.state().jobs[job]!.status === 'ok', 'Stop fertig');
  await until(() => l.item('monitoring-grafana-1').status === 'down', 'gestoppt');
  await sleep(600);
  assert.deepEqual(titles(), []);
  await sleep(50);
  const restart = l.hub.act(key, 'restart');
  await until(() => l.hub.state().jobs[restart]!.status === 'ok' && l.item('monitoring-grafana-1').status === 'ok', 'Neustart');
  assert.throws(() => l.hub.act('d1/n/gibtsnicht', 'start'), /nicht mehr/);
});

test('Aktionen: Dashboard-Verbindung und Nodes sind geschützt; Fehler werden angezeigt', async () => {
  l = await lab([pveInput(['100.64.0.11'], { actionsEnabled: true }), media({ actionsEnabled: true }), dockerInput('100.64.0.31', 'raspi', { actionsEnabled: true })]);
  assert.throws(() => l.hub.act(l.item('socket-proxy-socket-proxy-1').key, 'stop'), /Socket-Proxy/);
  assert.throws(() => l.hub.act('p1/node/pve1', 'stop'), /Nodes/);
  const job = l.hub.act(l.item('uptime-kuma').key, 'stop');
  await until(() => l.hub.state().jobs[job]!.status === 'error', 'Fehler');
  assert.match(l.hub.state().jobs[job]!.message!, /mit-aktionen/);
  l.world.setContainer('uptime-kuma', { state: 'exited' });
  await until(() => titles().length === 1, 'nach gescheitertem Stop weiter überwacht');
});

test('Nach Neustart mit ausgefallenem Host sind die letzten Daten noch da', async () => {
  l = await lab([media()]);
  const at = host('docker-media').lastDataAt!;
  l.world.dockers[0]!.mode = 'refuse';
  await l.restart(); await l.hub.pollAll();
  assert.equal(host('docker-media').status, 'unreachable');
  assert.ok(host('docker-media').lastDataAt! >= at);
  assert.equal(l.item('media-sonarr-1').status, 'unknown');
});

test('Host entfernen räumt alles auf; Umbenennen unterbricht nichts', async () => {
  l = await lab([media(), apps()]);
  l.hub.setPrefs(l.item('media-sonarr-1').key, { name: 'Serien' });
  l.hub.saveHost(media({ id: 1, name: 'Medien' }));
  assert.equal(host('Medien').status, 'ok');
  l.hub.removeHost(1);
  assert.ok(!Object.keys(l.hub.state().items).some((k) => k.startsWith('d1/')));
  assert.equal(l.db.prepare('SELECT count(*) AS n FROM prefs').get()!.n, 0);
  assert.throws(() => l.hub.saveHost(apps()), /schon bei "docker-apps"/);
});
