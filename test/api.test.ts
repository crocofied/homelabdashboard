import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Hono } from 'hono';
import { createApp } from '../src/server/app.ts';
import { Auth } from '../src/server/auth.ts';
import { Passkeys } from '../src/server/passkeys.ts';
import { DEMO_SECRET } from '../src/server/demo/world.ts';
import type { FullState, TestResult } from '../src/shared/types.ts';
import { dockerInput, lab, pveInput, type Lab } from './helpers.ts';

const PASSWORD = 'ein gutes Passwort';
const NEW_PASSWORD = 'neues langes Passwort';
const NTFY_TOKEN = 'tk_geheimes_ntfy_token';
let l: Lab;
let app: Hono;
let cookie = '';
let client = 'a';
let logs = '';
const write = process.stdout.write.bind(process.stdout);

before(async () => {
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: never[]) => { logs += chunk.toString(); return write(chunk, ...rest); }) as typeof process.stdout.write;
  l = await lab([pveInput()]);
  app = createApp({ auth: new Auth(l.db), hub: l.hub, notifier: l.notifier, icons: l.icons, monitoring: l.monitoring, watchdog: l.watchdog, passkeys: new Passkeys(l.db), demo: null, clientAddress: () => client });
});
after(async () => { process.stdout.write = write; await l.close(); });

const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => app.request(`http://dash${path}`, {
  method, headers: { host: 'dash', 'content-type': 'application/json', cookie, ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const sessionOf = (res: Response) => /hz_session=[^;]+/.exec(res.headers.get('set-cookie') ?? '')?.[0] ?? '';

test('Ohne Anmeldung ist nur die Sitzungsabfrage offen', async () => {
  assert.deepEqual(await (await call('GET', '/api/session')).json(), { needsSetup: true, authenticated: false, demo: false, passkey: false });
  for (const [m, p] of [['GET', '/api/state'], ['GET', '/api/events'], ['POST', '/api/hosts'], ['POST', '/api/actions'], ['GET', '/api/notifications'], ['DELETE', '/api/hosts/1']] as const) {
    assert.equal((await call(m, p, m === 'POST' ? {} : undefined)).status, 401, `${m} ${p}`);
  }
});

test('Ersteinrichtung genau einmal, Cookie ist geschützt', async () => {
  assert.equal((await call('POST', '/api/setup', { password: 'kurz' })).status, 400);
  const res = await call('POST', '/api/setup', { password: PASSWORD });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('set-cookie')!, /HttpOnly.*SameSite=Strict/);
  cookie = sessionOf(res);
  assert.equal((await call('POST', '/api/setup', { password: 'noch ein Passwort' })).status, 400);
  assert.equal((await call('GET', '/api/state')).status, 200);
  const stored = l.db.prepare("SELECT value FROM settings WHERE key='password'").get()!.value as string;
  assert.match(stored, /^scrypt\$/);
});

test('Fremde Webseiten können nichts auslösen', async () => {
  assert.equal((await call('POST', '/api/logout', {}, { origin: 'http://evil.example' })).status, 403);
  assert.equal((await call('POST', '/api/logout', {}, { 'content-type': 'text/plain' })).status, 403);
  assert.equal((await call('POST', '/api/prefs', { key: 'x' }, { origin: 'http://dash' })).status, 400);
  assert.match((await call('GET', '/api/state')).headers.get('content-security-policy')!, /script-src 'self'/);
});

test('Anmeldung wird nach mehreren Fehlversuchen gebremst', async () => {
  client = 'angreifer';
  for (let i = 0; i < 5; i++) assert.equal((await call('POST', '/api/login', { password: 'falsch' })).status, 401);
  const locked = await call('POST', '/api/login', { password: PASSWORD });
  assert.equal(locked.status, 429);
  assert.ok(Number(locked.headers.get('retry-after')) > 0);
  client = 'a';
  assert.equal((await call('POST', '/api/login', { password: PASSWORD })).status, 200);
});

test('Verbindung testen: Erfolg, unbekanntes Zertifikat, falsches Secret, toter Host', async () => {
  const check = async (input: unknown) => (await (await call('POST', '/api/hosts/test', input)).json()) as TestResult;
  const good = await check(pveInput(['100.64.0.13']));
  assert.ok(good.ok);
  assert.match(good.summary, /1 Node, 1 LXCs, 0 VMs/);
  const input = pveInput(['100.64.0.13']);
  const unknown = await check({ ...input, addresses: [{ ...input.addresses[0], fingerprint: null }] });
  assert.equal(unknown.ok, false);
  assert.match(unknown.addresses[0]!.seenFingerprint!, /^([0-9A-F]{2}:){31}/);
  assert.match((await check({ ...input, secret: 'falsches-secret' })).summary, /abgelehnt/);
  assert.match((await check(dockerInput('100.64.0.99', 'x'))).summary, /abgelehnt/);
});

test('Gespeichertes Secret geht nie an eine neue Adresse', async () => {
  const moved = pveInput(['100.64.0.66'], { id: 1, secret: '' });
  for (const path of ['/api/hosts/test', '/api/hosts']) {
    const res = await call('POST', path, moved);
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { error: string }).error, /Secret erneut eingeben/);
  }
  assert.equal((await call('POST', '/api/hosts', pveInput(['100.64.0.11'], { id: 1, secret: '', name: 'Umbenannt' }))).status, 200);
  await l.hub.pollAll();
  assert.equal(l.hub.state().hosts[1]!.status, 'ok', 'Token bleibt beim Bearbeiten erhalten');
});

test('ntfy: speichern, testen, Token bleibt auf dem Server', async () => {
  const ntfy = { enabled: true, server: 'http://100.64.0.99', topic: 'mein-homelab', token: NTFY_TOKEN };
  assert.deepEqual(await (await call('PUT', '/api/notifications', ntfy)).json(), { enabled: true, server: 'http://100.64.0.99', topic: 'mein-homelab', hasToken: true });
  assert.equal((await call('POST', '/api/notifications/test', { ...ntfy, token: '' })).status, 200);
  assert.equal(l.world.messages[0]!.title, 'Testnachricht');
  assert.equal((await call('PUT', '/api/notifications', { ...ntfy, token: '', server: 'https://woanders.example' })).status, 502);
  assert.equal((await call('PUT', '/api/notifications', { ...ntfy, topic: 'un gültig' })).status, 502);
});

test('Live-Verbindung liefert erst den Gesamtstand, dann Änderungen', async () => {
  const res = await call('GET', '/api/events');
  assert.match(res.headers.get('content-type')!, /text\/event-stream/);
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let text = '';
  while (!text.includes('event: state') || !text.includes('\n\n')) text += (await reader.read()).value ?? '';
  l.hub.setPrefs('p1/guest/102', { name: 'Werbeblocker' });
  while (!text.includes('Werbeblocker')) text += (await reader.read()).value ?? '';
  assert.match(text, /event: patch/);
  await reader.cancel();
});

test('Tokens stehen nirgends: nicht in Antworten, Logs oder lesbar in der Datenbank', async () => {
  const bodies = await Promise.all(['/api/state', '/api/notifications', '/api/session'].map(async (p) => (await call('GET', p)).text()));
  const dump = ['hosts', 'settings', 'snapshots', 'outbox'].map((t) => JSON.stringify(l.db.prepare(`SELECT * FROM ${t}`).all())).join();
  for (const [name, text] of Object.entries({ Antworten: bodies.join(), Logs: logs, Datenbank: dump })) {
    for (const secret of [DEMO_SECRET, NTFY_TOKEN, PASSWORD]) assert.ok(!text.includes(secret), `${name} enthält ${secret.slice(0, 4)}…`);
  }
  assert.equal((JSON.parse(bodies[0]!) as FullState).hosts[1]!.hasSecret, true);
});

test('Passwort ändern beendet alle anderen Sitzungen', async () => {
  const other = sessionOf(await call('POST', '/api/login', { password: PASSWORD }));
  assert.equal((await call('POST', '/api/password', { current: 'falsch', next: NEW_PASSWORD })).status, 400);
  const res = await call('POST', '/api/password', { current: PASSWORD, next: NEW_PASSWORD });
  assert.equal(res.status, 200);
  cookie = other;
  assert.equal((await call('GET', '/api/state')).status, 401);
  cookie = sessionOf(res);
  assert.equal((await call('GET', '/api/state')).status, 200);
  await call('POST', '/api/logout', {});
  assert.equal((await call('GET', '/api/state')).status, 401);
});

test('Neue Bereiche: nur mit Anmeldung, Eingaben werden geprüft', async () => {
  const saved = cookie;
  cookie = '';
  for (const [m, p] of [['GET', '/api/history'], ['GET', '/api/watchdog'], ['GET', '/api/monitoring'], ['GET', '/api/passkeys'], ['POST', '/api/maintenance'], ['POST', '/api/layout'],
    ['POST', '/api/groups'], ['POST', '/api/links'], ['DELETE', '/api/links/1'], ['POST', '/api/passkeys/register-options'], ['POST', '/api/passkeys/register'], ['POST', '/api/passkeys/remove']] as const) {
    assert.equal((await call(m, p, m === 'GET' ? undefined : {})).status, 401, `${m} ${p}`);
  }
  client = 'bereiche';
  cookie = sessionOf(await call('POST', '/api/login', { password: NEW_PASSWORD }));
  assert.notEqual(cookie, '');
  for (const [p, b] of [['/api/layout', { section: 'x', keys: [] }], ['/api/layout', { section: null, keys: [1] }], ['/api/layout', { section: null, keys: ['gibt-es-nicht'] }],
    ['/api/maintenance', { hostId: 'a', minutes: 5 }], ['/api/maintenance', { hostId: null, minutes: -5 }], ['/api/maintenance', { hostId: null, minutes: 1e9 }],
    ['/api/groups', { name: {} }], ['/api/links', { name: 'x', url: 'file:///etc/passwd' }]] as const) {
    assert.equal((await call('POST', p, b)).status, 400, `${p} ${JSON.stringify(b)}`);
  }
  assert.equal((await call('PUT', '/api/monitoring', {})).status, 400);
  assert.equal((await call('PUT', '/api/watchdog', { enabled: true, url: 5 })).status, 400);
  const pings = l.world.pings.length;
  assert.equal((await call('POST', '/api/watchdog/test', { enabled: true, url: 'http://100.64.0.98/ping/geheimer-pfad' })).status, 200);
  assert.equal(l.world.pings.length, pings + 1);
  const put = await call('PUT', '/api/watchdog', { enabled: true, url: 'http://100.64.0.98/ping/geheimer-pfad' });
  const text = await put.text();
  assert.match(text, /"host":"100.64.0.98"/);
  assert.ok(!text.includes('geheimer-pfad') && !logs.includes('geheimer-pfad'));
  cookie = saved;
});

test('Passkey: nur über HTTPS, Hinzufügen nur mit Passwort, falsche Antworten werden abgelehnt', async () => {
  client = 'passkey';
  cookie = sessionOf(await call('POST', '/api/login', { password: NEW_PASSWORD }));
  const https = { origin: 'https://dash', 'x-forwarded-proto': 'https' };
  assert.equal((await call('POST', '/api/passkeys/register-options', { password: NEW_PASSWORD }, { origin: 'http://dash' })).status, 400, 'ohne HTTPS');
  assert.equal((await call('POST', '/api/passkeys/register-options', { password: 'falsch' }, https)).status, 400, 'falsches Passwort');
  const options = await (await call('POST', '/api/passkeys/register-options', { password: NEW_PASSWORD }, https)).json() as { rp: { id: string }; challenge: string };
  assert.equal(options.rp.id, 'dash');
  assert.ok(options.challenge.length > 20);
  assert.equal((await call('POST', '/api/passkeys/register', { name: 'x', response: {} }, https)).status, 400);
  assert.deepEqual(await (await call('GET', '/api/passkeys')).json(), []);
  cookie = '';
  assert.equal((await call('POST', '/api/passkeys/login-options', {}, https)).status, 200);
  assert.equal((await call('POST', '/api/passkeys/login', { id: 'unbekannt' }, https)).status, 401);
});
