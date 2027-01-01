import type { DatabaseSync } from 'node:sqlite';
import type { HistoryEntry } from '../shared/types.ts';

const KEEP_MS = 30 * 24 * 3600_000;
const LIST_LIMIT = 500;

interface Row {
  id: number; key: string; title: string; kind: string; host: string | null; cause: string;
  started_at: number; ended_at: number | null; end_reason: string | null; silent: string | null;
}
export type NewEntry = Pick<HistoryEntry, 'key' | 'title' | 'kind' | 'host' | 'cause' | 'startedAt' | 'silent'>;

/** Ausfälle der letzten 30 Tage. "held" markiert, was die Ruhezeit für die Sammelmeldung zurückhält. */
export class History {
  #db: DatabaseSync;
  #purgedAt = 0;
  revision = Date.now();

  constructor(db: DatabaseSync) { this.#db = db; }

  open(entry: NewEntry): void {
    const { key, title, kind, host, cause, startedAt, silent } = entry;
    this.#db.prepare('UPDATE history SET ended_at = ? WHERE key = ? AND ended_at IS NULL').run(startedAt, key);
    this.#db.prepare('INSERT INTO history (key, title, kind, host, cause, started_at, silent) VALUES (?,?,?,?,?,?,?)')
      .run(key, title, kind, host, cause, startedAt, silent);
    this.revision++;
  }

  /** Nachträglich doch gemeldet, z. B. nach Ende der Wartung */
  unsilence(key: string): void {
    this.#db.prepare('UPDATE history SET silent = NULL WHERE key = ? AND ended_at IS NULL').run(key);
    this.revision++;
  }

  close(key: string, at: number, reason: string | null = null): void {
    if (this.#db.prepare('UPDATE history SET ended_at = ?, end_reason = ? WHERE key = ? AND ended_at IS NULL').run(at, reason, key).changes) this.revision++;
  }

  closePrefix(matches: (key: string) => boolean, at: number, reason: string): void {
    for (const { key } of this.#db.prepare('SELECT DISTINCT key FROM history WHERE ended_at IS NULL').all() as { key: string }[]) {
      if (matches(key)) this.close(key, at, reason);
    }
  }

  hold(key: string): void {
    this.#db.prepare('UPDATE history SET held = 1 WHERE id = (SELECT max(id) FROM history WHERE key = ?)').run(key);
  }

  get hasHeld(): boolean { return this.#db.prepare('SELECT 1 FROM history WHERE held = 1 LIMIT 1').get() !== undefined; }

  takeHeld(): HistoryEntry[] {
    const rows = this.#db.prepare('SELECT * FROM history WHERE held = 1 ORDER BY started_at').all() as unknown as Row[];
    this.#db.prepare('UPDATE history SET held = 0 WHERE held = 1').run();
    return rows.map(toEntry);
  }

  list(): HistoryEntry[] {
    return (this.#db.prepare('SELECT * FROM history ORDER BY ended_at IS NOT NULL, started_at DESC LIMIT ?').all(LIST_LIMIT) as unknown as Row[]).map(toEntry);
  }

  purge(now: number): void {
    if (now - this.#purgedAt < 3600_000) return;
    this.#purgedAt = now;
    if (this.#db.prepare('DELETE FROM history WHERE ended_at < ? AND held = 0').run(now - KEEP_MS).changes) this.revision++;
  }
}

const toEntry = (r: Row): HistoryEntry => ({
  id: r.id, key: r.key, title: r.title, kind: r.kind, host: r.host, cause: r.cause, startedAt: r.started_at, endedAt: r.ended_at,
  endReason: r.end_reason, silent: r.silent,
});
