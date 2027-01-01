import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { dockerInput, lab, pveInput, sleep, until, type Lab } from './helpers.ts';

let l: Lab;
afterEach(() => l.close());
const titles = () => l.world.messages.map((m) => m.title);
const apps = (patch = {}) => dockerInput('100.64.0.22', 'docker-apps', patch);
const hostId = (name: string) => Object.values(l.hub.state().hosts).find((h) => h.name === name)!.id;
const clockAt = (offsetMinutes: number) => { const d = new Date(Date.now() + offsetMinutes * 60_000); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const quietNow = (enabled: boolean) => { l.monitoring.save({ ...l.monitoring.options, quiet: { enabled, from: clockAt(-60), to: clockAt(60) } }); l.hub.reevaluate(); };
const fail = (name: string) => l.world.setContainer(name, { state: 'exited', exitCode: 1 });
const fix = (name: string) => l.world.setContainer(name, { state: 'running' });

// ---------- 1. Erreichbarkeit ----------

test('Container läuft, Weboberfläche antwortet nicht: Alarm und Entwarnung', async () => {
  l = await lab([apps()]);
  await until(() => l.item('immich-server-1').probe?.status === 'ok', 'erste Antwort');
  assert.equal(l.item('immich-server-1').probe!.detail, 'HTTP 200');
  l.world.find('immich-server-1').web = false;
  await until(() => l.item('immich-server-1').state === 'no-response', 'Zustand');
  await until(() => titles().length === 1, 'Meldung');
  assert.match(l.world.messages[0]!.message, /Weboberfläche antwortet nicht/);
  l.world.find('immich-server-1').web = true;
  await until(() => titles().length === 2, 'Entwarnung');
  assert.equal(l.item('immich-server-1').status, 'ok');
});

test('Nie erreichbare Adresse und abgeschaltete Prüfung lösen keinen Alarm aus', async () => {
  const world = (name: string) => l.world.find(name);
  l = await lab([apps()]);
  const key = l.item('immich-server-1').key;
  // Diese Adresse gibt es nicht und gab es nie.
  l.hub.setPrefs(l.item('monitoring-grafana-1').key, { url: 'http://100.64.0.22:9999' });
  await until(() => l.item('monitoring-grafana-1').probe?.status === 'fail', 'Prüfung schlägt fehl');
  assert.deepEqual([l.item('monitoring-grafana-1').status, l.item('monitoring-grafana-1').probe!.everOk], ['ok', false]);
  await until(() => l.item('immich-server-1').probe?.status === 'ok', 'erste Antwort');
  l.hub.setPrefs(key, { probe: false });
  world('immich-server-1').web = false;
  await sleep(700);
  assert.equal(l.item('immich-server-1').probe, null);
  assert.deepEqual(titles(), []);
});

test('Nach einem Neustart darf ein Dienst erst hochfahren, bleibt er stumm, zählt es als Ausfall', async () => {
  l = await lab([apps()], { probeMs: 600 });
  const name = 'immich-server-1';
  await until(() => l.item(name).probe?.status === 'ok', 'erste Antwort');
  const seen = new Set<string>();
  const watch = setInterval(() => seen.add(l.item(name).state), 5);
  const restart = async () => { fail(name); await until(() => l.item(name).state === 'exited', 'gestoppt'); l.world.find(name).web = false; fix(name); await until(() => l.item(name).state === 'starting', 'fährt hoch'); };
  await restart();
  l.world.find(name).web = true;
  await until(() => l.item(name).status === 'ok', 'bereit');
  assert.ok(!seen.has('no-response'), 'kein falscher Ausfall');
  await restart();
  await until(() => l.item(name).state === 'no-response', 'bleibt stumm');
  clearInterval(watch);
});

test('Gestoppter Container zählt als gestoppt, nicht als stumme Weboberfläche', async () => {
  l = await lab([apps()]);
  await until(() => l.item('monitoring-grafana-1').probe?.status === 'ok', 'erste Antwort');
  fail('monitoring-grafana-1');
  await until(() => titles().length === 1, 'Meldung');
  assert.match(l.world.messages[0]!.message, /ist gestoppt/);
  await sleep(500);
  assert.equal(titles().length, 1);
});

// ---------- 2. Totmannschalter ----------

test('Totmannschalter pingt regelmäßig, meldet Fehler und schützt die Adresse', async () => {
  l = await lab([apps()], { pingMs: 50 });
  l.watchdog.save({ enabled: true, url: 'http://100.64.0.98/ping/sehr-geheim' });
  await until(() => l.world.pings.length >= 3, 'mehrere Pings');
  assert.equal(l.watchdog.settings.host, '100.64.0.98');
  assert.ok(!JSON.stringify([l.watchdog.settings, l.db.prepare('SELECT * FROM settings').all(), l.hub.state()]).includes('sehr-geheim'));
  l.world.watchdogMode = 'refuse';
  await until(() => l.hub.state().meta.watchdogError !== null, 'Fehler sichtbar');
  l.world.watchdogMode = 'ok';
  await until(() => l.hub.state().meta.watchdogError === null, 'wieder gut');
  l.watchdog.save({ enabled: false });
  await sleep(100);
  const count = l.world.pings.length;
  await sleep(200);
  assert.equal(l.world.pings.length, count, 'ausgeschaltet heißt still');
  assert.equal(l.watchdog.settings.hasUrl, true);
  // Ein hängendes Dashboard darf sich nicht gesund melden.
  l.watchdog.save({ enabled: true });
  await l.hub.stop();
  const before = l.world.pings.length;
  await l.watchdog.tick(false);
  assert.equal(l.world.pings.length, before);
  assert.throws(() => l.watchdog.save({ enabled: true, url: 'ftp://x' }), /https:\/\//);
  l.watchdog.save({ enabled: false, url: null });
  assert.equal(l.watchdog.settings.hasUrl, false);
  assert.throws(() => l.watchdog.save({ enabled: true }), /Ping-Adresse/);
});

// ---------- 3. Wartung ----------

test('Wartung eines Hosts: still bis zum Ende, auch nach Neustart des Dashboards, dann Meldung', async () => {
  l = await lab([apps(), dockerInput('100.64.0.31', 'raspberrypi')]);
  l.hub.setMaintenance(hostId('docker-apps'), Date.now() + 60_000);
  fail('monitoring-grafana-1');
  l.world.setContainer('smarthome-mosquitto-1', { state: 'exited' });
  await until(() => titles().length === 1, 'nur der andere Host meldet');
  await sleep(500);
  assert.deepEqual(titles(), ['mosquitto ausgefallen']);
  await l.restart();
  await sleep(600);
  assert.equal(titles().length, 1);
  assert.equal(l.hub.history().find((e) => e.title === 'grafana')!.silent, 'Wartung');
  l.hub.setMaintenance(hostId('docker-apps'), null);
  await until(() => titles().length === 2, 'Meldung nach der Wartung');
  assert.equal(titles()[0], 'grafana ausgefallen');
  assert.equal(l.hub.history().find((e) => e.title === 'grafana')!.silent, null);
});

test('Wartung für alles endet von selbst', async () => {
  l = await lab([pveInput(['100.64.0.11', '100.64.0.12']), apps()]);
  l.hub.setMaintenance(null, Date.now() + 1_200);
  l.world.nodes[1]!.online = false;
  await sleep(800);
  assert.deepEqual(titles(), []);
  await until(() => titles().length >= 1, 'Meldung nach Ablauf');
  await sleep(400);
  assert.deepEqual(titles(), ['pve2 ausgefallen']);
  assert.equal(l.hub.state().meta.maintenanceUntil, null);
});

// ---------- 4. Verlauf ----------

test('Verlauf: Beginn, Ende und Ursache; selbst gestoppt beendet einen Eintrag', async () => {
  l = await lab([apps({ actionsEnabled: true })]);
  assert.deepEqual(l.hub.history(), []);
  const revision = l.hub.state().meta.historyRevision;
  l.world.setContainer('paperless-paperless-1', { health: 'unhealthy' });
  await until(() => l.hub.history().length === 1, 'Eintrag');
  const open = l.hub.history()[0]!;
  assert.deepEqual([open.title, open.host, open.cause, open.endedAt], ['paperless', 'docker-apps', 'Healthcheck schlägt fehl', null]);
  assert.ok(l.hub.state().meta.historyRevision > revision);
  l.world.setContainer('paperless-paperless-1', { health: 'healthy' });
  await until(() => l.hub.history()[0]!.endedAt !== null, 'beendet');
  assert.ok(l.hub.history()[0]!.endedAt! >= open.startedAt);
  fail('monitoring-grafana-1');
  await until(() => l.hub.history().length === 2, 'zweiter Eintrag');
  l.hub.act(l.item('monitoring-grafana-1').key, 'stop');
  await until(() => l.hub.history().every((e) => e.endedAt !== null), 'durch Stop beendet');
  assert.equal(l.hub.history().find((e) => e.title === 'grafana')!.endReason, 'von dir gestoppt');
  l.hub.removeHost(hostId('docker-apps'));
  assert.equal(l.hub.history().length, 2, 'bleibt nach dem Entfernen des Hosts lesbar');
});

// ---------- 6. Speicher ----------

test('Voller Speicher: eine Meldung, Entwarnung mit Abstand; auch wenn er schon beim Eintragen voll war', async () => {
  l = await lab([]);
  const nas = l.world.storages.find((s) => s.name === 'nas-backup')!;
  nas.usedGb = 3420;
  l.hub.saveHost(pveInput(['100.64.0.11', '100.64.0.12']));
  await until(() => titles().length === 1, 'Warnung');
  assert.equal(titles()[0], 'nas-backup: Speicher zu 95 % voll');
  assert.equal(l.item('nas-backup').diskFull, true);
  assert.equal(Object.values(l.hub.state().items).filter((i) => i.name === 'nas-backup').length, 1, 'gemeinsamer Speicher nur einmal');
  nas.usedGb = 3200; // 88,9 %: noch kein deutlicher Abstand
  await sleep(500);
  assert.equal(titles().length, 1);
  nas.usedGb = 2000;
  await until(() => titles().length === 2, 'Entwarnung');
  assert.equal(titles()[0], 'nas-backup: wieder genug Platz');
  assert.equal(l.item('nas-backup').diskFull, false);
});

test('Speicherwarnung ausgeschaltet: nichts bleibt stehen', async () => {
  l = await lab([pveInput(['100.64.0.11', '100.64.0.12'])]);
  l.world.storages.find((s) => s.name === 'nas-backup')!.usedGb = 3420;
  await until(() => titles().length === 1, 'Warnung');
  l.monitoring.save({ ...l.monitoring.options, disk: { enabled: false, percent: 90 } });
  l.hub.reevaluate();
  assert.equal(l.item('nas-backup').diskFull, false);
  assert.equal(l.hub.history()[0]!.endReason, 'Warnung ausgeschaltet');
  await sleep(500);
  assert.equal(titles().length, 1);
});

// ---------- 7. Ruhezeit ----------

test('Ruhezeit: Wichtiges und Hosts sofort, der Rest gesammelt danach', async () => {
  l = await lab([apps(), dockerInput('100.64.0.31', 'raspberrypi')]);
  quietNow(true);
  l.hub.setPrefs(l.item('vaultwarden-vaultwarden-1').key, { important: true });
  for (const name of ['vaultwarden-vaultwarden-1', 'monitoring-grafana-1', 'paperless-paperless-1']) fail(name);
  l.world.dockers[2]!.mode = 'refuse';
  await until(() => titles().length === 2, 'Wichtiges');
  await sleep(500);
  assert.deepEqual(titles().sort(), ['raspberrypi nicht erreichbar', 'vaultwarden ausgefallen']);
  fix('monitoring-grafana-1');
  await until(() => l.hub.history().find((e) => e.title === 'grafana')!.endedAt !== null, 'grafana läuft wieder');
  assert.equal(titles().length, 2);
  await l.restart();
  quietNow(false);
  await until(() => titles().length === 3, 'Sammelmeldung');
  await sleep(300);
  assert.equal(titles().length, 3);
  assert.equal(titles()[0], 'Ruhezeit: 2 Ausfälle, 1 davon dauert an');
  assert.match(l.world.messages[0]!.message, /grafana: .* läuft wieder/);
  assert.match(l.world.messages[0]!.message, /paperless: .* dauert an/);
});

// ---------- 10./11. Gruppen und eigene Links ----------

test('Gruppen: anlegen, sortieren, zuordnen, löschen – und nach Neustart noch da', async () => {
  l = await lab([apps()]);
  const [a, b] = [l.hub.addGroup(' Fotos '), l.hub.addGroup('Rest')];
  l.hub.orderGroups([b, a]);
  const [immich, grafana, paperless] = ['immich-server-1', 'monitoring-grafana-1', 'paperless-paperless-1'].map((n) => l.item(n).key) as [string, string, string];
  l.hub.arrange({ section: a, keys: [paperless, immich] });
  l.hub.arrange({ section: 'favorites', keys: [grafana] });
  await l.restart();
  const groups = Object.values(l.hub.state().groups).sort((x, y) => x.position - y.position);
  assert.deepEqual(groups.map((g) => g.name), ['Rest', 'Fotos']);
  assert.deepEqual([l.item('paperless-paperless-1'), l.item('immich-server-1')].map((i) => [i.groupId, i.position]), [[a, 0], [a, 1]]);
  assert.equal(l.item('monitoring-grafana-1').favorite, true);
  l.hub.arrange({ section: a, keys: [grafana, paperless, immich] });
  assert.deepEqual([l.item('monitoring-grafana-1').favorite, l.item('monitoring-grafana-1').groupId], [false, a]);
  assert.throws(() => l.hub.arrange({ section: 999, keys: [immich] }), /Gruppe gibt es nicht/);
  assert.throws(() => l.hub.addGroup('  '), /Namen eintragen/);
  l.hub.removeGroup(a);
  assert.deepEqual([l.item('immich-server-1').groupId, Object.keys(l.hub.state().groups).length], [null, 1]);
  await l.restart();
  assert.equal(l.item('immich-server-1').groupId, null);
});

test('Eigener Link: Status, Alarm, Bearbeiten, Löschen', async () => {
  l = await lab([]);
  assert.throws(() => l.hub.addLink('Böse', 'javascript:alert(1)'), /gültige http/);
  const key = l.hub.addLink('Router', '100.64.0.1');
  const link = () => l.hub.state().items[key]!;
  await until(() => link().state === 'reachable', 'erreichbar');
  assert.deepEqual([link().url, link().visible, link().hostId], ['http://100.64.0.1', true, 0]);
  l.world.routerUp = false;
  await until(() => titles().length === 1, 'Meldung');
  assert.equal(titles()[0], 'Router ausgefallen');
  l.hub.setPrefs(key, { name: 'Fritzbox', favorite: true });
  assert.equal(link().displayName, 'Fritzbox');
  l.hub.setPrefs(key, { probe: false });
  assert.equal(link().state, 'unchecked');
  await l.restart();
  assert.deepEqual([link().displayName, link().favorite], ['Fritzbox', true]);
  assert.throws(() => l.hub.act(key, 'stop'), /gibt es nicht/);
  l.hub.removeLink(Number(key.slice(2)));
  assert.equal(l.hub.state().items[key], undefined);
  assert.equal(l.db.prepare('SELECT count(*) AS n FROM prefs').get()!.n, 0);
  assert.ok(l.hub.history().every((e) => e.endedAt !== null));
});

// ---------- 14. Auslastung ----------

test('CPU und RAM der Container nur, solange jemand zusieht; gesperrter Proxy wird gemeldet', async () => {
  l = await lab([apps()]);
  await sleep(100);
  assert.equal(l.item('monitoring-grafana-1').metrics, undefined);
  const { unsubscribe } = l.hub.subscribe(() => {});
  const metrics = () => l.item('monitoring-grafana-1').metrics;
  await until(() => metrics()?.cpu != null, 'CPU aus zwei Messungen');
  const sim = l.world.find('monitoring-grafana-1');
  assert.equal(metrics()!.mem, sim.memMb * 1024 ** 2, 'ohne Dateicache');
  assert.ok(Math.abs(metrics()!.cpu! - sim.cpu) < 0.005, `CPU ${metrics()!.cpu} statt ${sim.cpu}`);
  assert.equal(l.item('alte-testdatenbank').metrics, undefined, 'gestoppte werden nicht gefragt');
  unsubscribe();
  await until(() => metrics() === undefined, 'niemand sieht zu');
  await l.close();

  l = await lab([]);
  l.world.statsAllowed = false;
  l.hub.saveHost(apps());
  const second = l.hub.subscribe(() => {});
  await until(() => Object.values(l.hub.state().hosts)[0]!.statsAvailable === false, 'Hinweis');
  assert.equal(Object.values(l.hub.state().hosts)[0]!.status, 'ok', 'der Rest läuft weiter');
  assert.match((await l.hub.testHost(apps())).warnings.join(), /Auslastung/);
  second.unsubscribe();
});
