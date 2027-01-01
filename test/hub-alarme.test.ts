import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { dockerInput, lab, pveInput, sleep, until, type Lab } from './helpers.ts';

let l: Lab;
afterEach(() => l.close());
const titles = () => l.world.messages.map((m) => m.title);
const media = (patch = {}) => dockerInput('100.64.0.21', 'docker-media', patch);
const apps = (patch = {}) => dockerInput('100.64.0.22', 'docker-apps', patch);
const host = (name: string) => Object.values(l.hub.state().hosts).find((h) => h.name === name)!;

test('Container-Ausfall und Entwarnung über ntfy', async () => {
  l = await lab([apps()]);
  l.world.setContainer('monitoring-grafana-1', { state: 'exited', exitCode: 1 });
  await until(() => titles().length === 1, 'Ausfallmeldung');
  assert.equal(titles()[0], 'grafana ausgefallen');
  assert.match(l.world.messages[0]!.message, /Container grafana auf docker-apps: ist gestoppt\. Seit \d\d:\d\d Uhr/);
  l.world.setContainer('monitoring-grafana-1', { state: 'running' });
  await until(() => titles().length === 2, 'Entwarnung');
  assert.equal(titles()[0], 'grafana läuft wieder');
});

test('Node fällt aus: genau eine Nachricht für LXCs, Docker-Host und Container', async () => {
  l = await lab([pveInput(['100.64.0.11', '100.64.0.12']), media()]);
  l.world.nodes[0]!.online = false;
  await until(() => titles().length >= 1, 'Meldung für den Node');
  await sleep(700);
  assert.deepEqual(titles(), ['pve1 ausgefallen']);
  assert.match(l.world.messages[0]!.message, /Betrifft 3 LXCs\/VMs und 6 Container/);
  const lxc = l.item('docker-media');
  assert.deepEqual([lxc.status, lxc.state], ['unknown', 'running']);
  assert.ok(lxc.metrics!.maxMem! > 0, 'letzte Werte statt Nullen');
  l.world.nodes[0]!.online = true;
  await until(() => titles().includes('pve1 läuft wieder'), 'Entwarnung');
  await sleep(500);
  assert.equal(titles().length, 2);
});

test('Falscher Token: Host meldet den Grund, Daten bleiben als veraltet stehen', async () => {
  l = await lab([pveInput()]);
  l.world.tokenValid = false;
  await until(() => titles().length === 1, 'Meldung');
  assert.match(host('heimnetz').error!, /Token wird abgelehnt/);
  assert.equal(l.item('pihole').status, 'unknown');
});

test('Selbst gestoppt: kein Alarm – weder für den LXC noch für den Docker-Host darin', async () => {
  l = await lab([pveInput(['100.64.0.11'], { actionsEnabled: true }), media()]);
  l.hub.act('p1/guest/101', 'stop');
  await until(() => l.item('docker-media').status === 'down', 'LXC gestoppt');
  await until(() => host('docker-media').status === 'unreachable', 'Docker-Host weg');
  await sleep(700);
  assert.deepEqual(titles(), []);
  assert.equal(l.item('docker-media').selfStopped, true);
  // übersteht auch einen Neustart des Dashboards
  await l.restart(); await sleep(600);
  assert.deepEqual(titles(), []);
  l.hub.act('p1/guest/101', 'start');
  await until(() => host('docker-media').status === 'ok' && l.item('docker-media').status === 'ok', 'läuft wieder');
  await sleep(300);
  assert.deepEqual(titles(), []);
  l.world.setGuest(101, 'stopped');
  await until(() => titles().length === 1, 'danach normale Überwachung');
});

test('ntfy nicht erreichbar: Meldung wird nachgeholt', async () => {
  l = await lab([apps()]);
  l.world.ntfyMode = 'refuse';
  l.world.setContainer('monitoring-grafana-1', { state: 'exited' });
  await until(() => l.hub.state().meta.ntfyError !== null, 'Fehler sichtbar');
  l.world.ntfyMode = 'ok';
  await l.notifier.flush(Date.now() + 3600_000);
  assert.deepEqual(titles(), ['grafana ausgefallen']);
  assert.equal(l.hub.state().meta.ntfyError, null);
});

test('Beenden während des Versands: Nachricht kommt nach dem Neustart nicht doppelt', async () => {
  l = await lab([apps()]);
  l.world.ntfyDelayMs = 300;
  l.world.setContainer('monitoring-grafana-1', { state: 'exited' });
  await until(() => titles().length === 1, 'Versand läuft');
  await l.restart();
  await sleep(600);
  assert.deepEqual(titles(), ['grafana ausgefallen']);
  assert.equal(l.db.prepare('SELECT count(*) AS n FROM outbox').get()!.n, 0);
});
