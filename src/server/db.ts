import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY, value TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS hosts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL CHECK (type IN ('proxmox','docker')),
  name TEXT NOT NULL,
  addresses TEXT NOT NULL,
  token_id TEXT,
  secret TEXT,
  actions_enabled INTEGER NOT NULL DEFAULT 0,
  muted INTEGER NOT NULL DEFAULT 0,
  parent TEXT NOT NULL DEFAULT 'auto'
) STRICT;
-- Letzter bekannter Stand, damit nach einem Neustart nichts verschwindet.
CREATE TABLE IF NOT EXISTS snapshots (
  host_id INTEGER PRIMARY KEY REFERENCES hosts(id) ON DELETE CASCADE,
  at INTEGER NOT NULL, json TEXT NOT NULL
) STRICT;
-- Eigene Anpassungen. Bleiben auch bestehen, wenn das Objekt gerade nicht existiert.
CREATE TABLE IF NOT EXISTS prefs (
  key TEXT PRIMARY KEY,
  host_id INTEGER NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  source_name TEXT NOT NULL,
  name TEXT, icon TEXT, url TEXT, visible INTEGER,
  favorite INTEGER NOT NULL DEFAULT 0, muted INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE IF NOT EXISTS alert_states (
  key TEXT PRIMARY KEY, json TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL, next_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, json TEXT NOT NULL
) STRICT;
`;

const MIGRATIONS: string[] = [
  SCHEMA,
  // v2: eigene Links, Gruppen, Verlauf, Web-Prüfung, Passkeys. prefs.host_id wird optional, weil Links keinen Host haben.
  `
CREATE TABLE groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, position INTEGER NOT NULL
) STRICT;
CREATE TABLE links (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, url TEXT NOT NULL
) STRICT;
CREATE TABLE prefs_v2 (
  key TEXT PRIMARY KEY,
  host_id INTEGER REFERENCES hosts(id) ON DELETE CASCADE,
  source_name TEXT NOT NULL,
  name TEXT, icon TEXT, url TEXT, visible INTEGER,
  favorite INTEGER NOT NULL DEFAULT 0, muted INTEGER NOT NULL DEFAULT 0,
  important INTEGER NOT NULL DEFAULT 0, probe INTEGER,
  group_id INTEGER REFERENCES groups(id) ON DELETE SET NULL, position INTEGER
) STRICT;
INSERT INTO prefs_v2 (key, host_id, source_name, name, icon, url, visible, favorite, muted)
  SELECT key, host_id, source_name, name, icon, url, visible, favorite, muted FROM prefs;
DROP TABLE prefs;
ALTER TABLE prefs_v2 RENAME TO prefs;
-- Adressen, die schon einmal geantwortet haben
CREATE TABLE probe_ok (
  key TEXT PRIMARY KEY, url TEXT NOT NULL
) STRICT;
CREATE TABLE history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL, host TEXT, cause TEXT NOT NULL,
  started_at INTEGER NOT NULL, ended_at INTEGER, end_reason TEXT, silent TEXT,
  held INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX history_key ON history (key, ended_at);
CREATE TABLE passkeys (
  id TEXT PRIMARY KEY, public_key TEXT NOT NULL, counter INTEGER NOT NULL, transports TEXT NOT NULL,
  name TEXT NOT NULL, rp_id TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER
) STRICT;
`,
];

/** Bringt die Datenbank Schritt für Schritt auf den aktuellen Stand; jeder Schritt gelingt ganz oder gar nicht. */
function migrate(db: DatabaseSync): void {
  const current = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  if (current > MIGRATIONS.length) throw new Error('Die Datenbank stammt von einer neueren Version des Dashboards.');
  for (let version = current; version < MIGRATIONS.length; version++) {
    transaction(db, () => db.exec(`${MIGRATIONS[version]} PRAGMA user_version = ${version + 1};`));
  }
}

export function openDb(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  migrate(db);
  return db;
}

export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export class Settings {
  #db: DatabaseSync;
  constructor(db: DatabaseSync) { this.#db = db; }

  get(key: string): string | null {
    const row = this.#db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }
  set(key: string, value: string): void {
    this.#db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }
  delete(key: string): void {
    this.#db.prepare('DELETE FROM settings WHERE key = ?').run(key);
  }
}
