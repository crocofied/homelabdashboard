import type { DatabaseSync } from 'node:sqlite';
import type { ProbeView } from '../shared/types.ts';
import { HostError, probeUrl, toHostError } from './http.ts';

const CONCURRENCY = 8;
/** Nach einem Fehlschlag schneller nachsehen, damit ein einzelner Aussetzer schnell erledigt ist. */
const RETRY_MS = 15_000;
/** Gerade gestartete Dienste brauchen oft einen Moment, bis sie antworten. */
const STARTUP_RETRY_MS = 3_000;

interface Target { url: string; view: ProbeView; nextAt: number; running: boolean; since: number }

/** Ruft regelmäßig die Links der Dienste auf. */
export class Prober {
  #db: DatabaseSync;
  #timeoutMs: number;
  #intervalMs: number;
  #targets = new Map<string, Target>();
  #known: Map<string, string>;
  #running = 0;
  onChange: () => void = () => {};

  constructor(db: DatabaseSync, timeoutMs: number, intervalMs: number) {
    this.#db = db;
    this.#timeoutMs = timeoutMs;
    this.#intervalMs = intervalMs;
    this.#known = new Map((db.prepare('SELECT key, url FROM probe_ok').all() as { key: string; url: string }[]).map((r) => [r.key, r.url]));
  }

  get(key: string): ProbeView | null { return this.#targets.get(key)?.view ?? null; }

  /** Legt fest, was geprüft wird. Nur Dienste übergeben, die laufen – sonst ist die Antwort schon bekannt. */
  sync(wanted: Map<string, string>): void {
    for (const key of this.#targets.keys()) if (!wanted.has(key)) this.#targets.delete(key);
    for (const [key, url] of wanted) {
      if (this.#targets.get(key)?.url === url) continue;
      this.#targets.set(key, {
        url, nextAt: 0, running: false, since: Date.now(), view: { status: 'pending', at: null, ms: null, detail: null, everOk: this.#known.get(key) === url },
      });
    }
    this.run();
  }

  run(now = Date.now()): void {
    for (const [key, target] of this.#targets) {
      if (this.#running >= CONCURRENCY) return;
      if (target.running || target.nextAt > now) continue;
      target.running = true;
      this.#running++;
      void this.#check(key, target).finally(() => {
        target.running = false;
        this.#running--;
        this.run();
      });
    }
  }

  async #check(key: string, target: Target): Promise<void> {
    const started = performance.now();
    let detail: string;
    let ok = false;
    try {
      const status = await probeUrl(target.url, this.#timeoutMs);
      // Auch 401 oder 404 beweisen, dass der Dienst antwortet. Erst ab 500 ist er kaputt.
      ok = status < 500;
      detail = `HTTP ${status}`;
    } catch (err) {
      detail = (err instanceof HostError ? err : toHostError(err)).message;
    }
    // Inzwischen entfernt, angehalten oder mit neuer Adresse
    if (this.#targets.get(key) !== target) return;
    const before = target.view;
    // Anlaufzeit: Wer früher geantwortet hat, darf nach dem Start ein Prüfintervall lang schweigen.
    if (!ok && before.status === 'pending' && before.everOk && Date.now() - target.since < this.#intervalMs) {
      target.view = { ...before, detail };
      target.nextAt = Date.now() + Math.min(STARTUP_RETRY_MS, this.#intervalMs / 2);
      if (before.detail === null) this.onChange();
      return;
    }
    target.view = {
      status: ok ? 'ok' : 'fail', at: Date.now(), ms: ok ? Math.round(performance.now() - started) : null, detail, everOk: target.view.everOk || ok,
    };
    target.nextAt = Date.now() + (ok ? this.#intervalMs : Math.min(RETRY_MS, this.#intervalMs));
    if (ok && this.#known.get(key) !== target.url) {
      this.#known.set(key, target.url);
      this.#db.prepare('INSERT INTO probe_ok (key, url) VALUES (?,?) ON CONFLICT (key) DO UPDATE SET url = excluded.url').run(key, target.url);
    }
    if (before.status !== target.view.status) this.onChange();
  }

  forget(matches: (key: string) => boolean): void {
    for (const key of [...this.#known.keys(), ...this.#targets.keys()]) {
      if (!matches(key)) continue;
      this.#known.delete(key);
      this.#targets.delete(key);
      this.#db.prepare('DELETE FROM probe_ok WHERE key = ?').run(key);
    }
  }

  stop(): void { this.#targets.clear(); }
}
