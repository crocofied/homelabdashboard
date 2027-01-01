import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { evaluate, type AlertNode, type AlertState } from '../src/server/alerts.ts';
import { openDb } from '../src/server/db.ts';
import { digest, isQuiet, Monitoring } from '../src/server/monitoring.ts';
import { siteFor } from '../src/server/passkeys.ts';
import type { HistoryEntry } from '../src/shared/types.ts';

test('Datenbank der Vorversion wird übernommen, eine neuere abgelehnt', () => {
  const dir = mkdtempSync(join(tmpdir(), 'homelab-db-'));
  const path = join(dir, 'alt.db');
  const old = new DatabaseSync(path);
  old.exec(`
    CREATE TABLE hosts (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL CHECK (type IN ('proxmox','docker')), name TEXT NOT NULL, addresses TEXT NOT NULL,
      token_id TEXT, secret TEXT, actions_enabled INTEGER NOT NULL DEFAULT 0, muted INTEGER NOT NULL DEFAULT 0, parent TEXT NOT NULL DEFAULT 'auto') STRICT;
    CREATE TABLE prefs (key TEXT PRIMARY KEY, host_id INTEGER NOT NULL REFERENCES hosts(id) ON DELETE CASCADE, source_name TEXT NOT NULL,
      name TEXT, icon TEXT, url TEXT, visible INTEGER, favorite INTEGER NOT NULL DEFAULT 0, muted INTEGER NOT NULL DEFAULT 0) STRICT;
    INSERT INTO hosts (type, name, addresses) VALUES ('docker', 'alt', '[]');
    INSERT INTO prefs (key, host_id, source_name, name, favorite) VALUES ('d1/c/x', 1, 'x', 'Mein Name', 1);`);
  old.close();
  const db = openDb(path);
  const row = db.prepare('SELECT name, favorite, important, probe, group_id FROM prefs').get()!;
  assert.deepEqual({ ...row }, { name: 'Mein Name', favorite: 1, important: 0, probe: null, group_id: null });
  assert.equal(db.prepare('SELECT name FROM hosts').get()!.name, 'alt');
  db.prepare('INSERT INTO prefs (key, host_id, source_name) VALUES (?, NULL, ?)').run('l/1', 'Link');
  db.close();
  openDb(path).close(); // ein zweiter Start ändert nichts mehr
  const future = new DatabaseSync(path);
  future.exec('PRAGMA user_version = 99');
  future.close();
  assert.throws(() => openDb(path), /neueren Version/);
  rmSync(dir, { recursive: true });
});

test('Ruhezeit: auch über Mitternacht, Grenzen inklusive Beginn und exklusive Ende', () => {
  const at = (h: number, m = 0) => new Date(2027, 0, 1, h, m);
  const night = { enabled: true, from: '22:00', to: '07:00' };
  assert.deepEqual([[21, 59], [22, 0], [3, 0], [6, 59], [7, 0]].map(([h, m]) => isQuiet(night, at(h!, m))), [false, true, true, true, false]);
  const noon = { enabled: true, from: '12:00', to: '13:30' };
  assert.deepEqual([[11, 59], [12, 0], [13, 29], [13, 30]].map(([h, m]) => isQuiet(noon, at(h!, m))), [false, true, true, false]);
  assert.equal(isQuiet({ ...night, enabled: false }, at(3)), false);
});

test('Sammelmeldung nennt beendete und andauernde Ausfälle', () => {
  const entry = (patch: Partial<HistoryEntry>): HistoryEntry => ({
    id: 1, key: 'k', title: 'grafana', kind: 'Container', host: 'h', cause: 'ist gestoppt', startedAt: new Date(2027, 0, 1, 2, 5).getTime(),
    endedAt: new Date(2027, 0, 1, 2, 30).getTime(), endReason: null, silent: null, ...patch,
  });
  const done = digest([entry({})]);
  assert.equal(done.title, 'Ruhezeit: 1 Ausfall, alles läuft wieder');
  assert.match(done.message, /grafana: 02:05 bis 02:30 Uhr, läuft wieder/);
  const mixed = digest([entry({}), entry({ title: 'immich', endedAt: null })]);
  assert.equal(mixed.title, 'Ruhezeit: 2 Ausfälle, 1 davon dauert an');
  assert.match(mixed.message, /immich: ist gestoppt, seit 02:05 Uhr, dauert an/);
  const many = digest(Array.from({ length: 25 }, () => entry({})));
  assert.match(many.message, /und 5 weitere/);
});

test('Warnschwelle pendelt nicht; Wartung läuft von selbst ab; falsche Eingaben werden abgelehnt', () => {
  const db = openDb(':memory:');
  const m = new Monitoring(db);
  assert.deepEqual([m.isDiskFull(89, 100, false), m.isDiskFull(90, 100, false), m.isDiskFull(88, 100, true), m.isDiskFull(86, 100, true)], [false, true, true, false]);
  const { disk, quiet } = m.options;
  assert.throws(() => m.save({ disk: { enabled: true, percent: 20 }, quiet }), /zwischen 50 und 99/);
  assert.throws(() => m.save({ disk, quiet: { enabled: true, from: '25:00', to: '07:00' } }), /HH:MM/);
  assert.throws(() => m.save({ disk, quiet: { enabled: true, from: '07:00', to: '07:00' } }), /gleich/);
  m.setMaintenance(null, 2_000, 1_000);
  assert.deepEqual([m.maintenanceUntil(null, 1_500), m.maintenanceUntil(null, 2_000)], [2_000, null]);
  assert.throws(() => m.setMaintenance(1, 1_000 + 8 * 24 * 3600_000, 1_000), /höchstens 7 Tage/);
  db.close();
});

test('Stumm kommt nur in den Verlauf; nach dem Einschalten folgt die Meldung ohne zweiten Eintrag', () => {
  const states = new Map<string, AlertState>();
  const node: AlertNode = { key: 'a', parent: null, status: 'ok', muted: true };
  const run = (now: number) => evaluate(now, [node], states, { delayMs: 100, recoverMs: 10 }).map((e) => (e.type === 'end' ? `end:${e.reason}` : `${e.type}:${e.log ? 'log' : ''}${e.notify ? 'notify' : ''}`));
  run(0);
  node.status = 'down';
  run(10);
  assert.deepEqual(run(200), ['down:log']);
  assert.deepEqual(run(300), []);
  node.muted = false;
  assert.deepEqual(run(400), ['down:notify']);
  node.status = 'ok';
  run(500);
  assert.deepEqual(run(600), ['up:lognotify']);
});

test('Gelöscht während eines Ausfalls: Verlauf endet nach 10 Minuten', () => {
  const states = new Map<string, AlertState>();
  const timing = { delayMs: 100, recoverMs: 10 };
  evaluate(0, [{ key: 'a', parent: null, status: 'ok', muted: false }], states, timing);
  evaluate(10, [{ key: 'a', parent: null, status: 'down', muted: false }], states, timing);
  evaluate(200, [{ key: 'a', parent: null, status: 'down', muted: false }], states, timing);
  assert.deepEqual(evaluate(1_000, [], states, timing), []);
  assert.deepEqual(evaluate(1_000 + 11 * 60_000, [], states, timing), [{ key: 'a', type: 'end', until: 1_000, reason: 'gone' }]);
});

test('Passkeys nur über HTTPS mit Namen oder localhost', () => {
  assert.deepEqual(siteFor('https://dash.tail1234.ts.net'), { origin: 'https://dash.tail1234.ts.net', rpId: 'dash.tail1234.ts.net' });
  assert.deepEqual(siteFor('http://localhost:8080'), { origin: 'http://localhost:8080', rpId: 'localhost' });
  for (const origin of ['http://dash.ts.net', 'https://100.64.0.1', 'https://[fd7a::1]', 'kaputt', undefined]) assert.equal(siteFor(origin), null, String(origin));
});
