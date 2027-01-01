import type { DatabaseSync } from 'node:sqlite';
import { hashPassword, newToken, sha256, verifyPassword } from './crypto.ts';
import { Settings } from './db.ts';
import { InputError } from './hosts.ts';

export const SESSION_MS = 30 * 24 * 3600_000;
const FREE_ATTEMPTS = 5;
const MAX_LOCK_MS = 15 * 60_000;
const MAX_WAITING = 4;

export class TooManyAttempts extends Error {
  seconds: number;
  constructor(seconds: number) {
    super(`Zu viele Versuche. Bitte ${seconds < 90 ? `${seconds} Sekunden` : `${Math.ceil(seconds / 60)} Minuten`} warten.`);
    this.seconds = seconds;
  }
}

export class Auth {
  #db: DatabaseSync;
  #settings: Settings;
  #failures = new Map<string, { count: number; until: number }>();
  #queue: Promise<unknown> = Promise.resolve();
  #waiting = 0;

  constructor(db: DatabaseSync) { this.#db = db; this.#settings = new Settings(db); }

  get needsSetup(): boolean { return this.#settings.get('password') === null; }

  #checkStrength(password: unknown): asserts password is string {
    if (typeof password !== 'string' || password.length < 10) throw new InputError('Das Passwort braucht mindestens 10 Zeichen.');
    if (password.length > 500) throw new InputError('Das Passwort ist zu lang.');
  }

  /** scrypt braucht bewusst viel Speicher – nacheinander rechnen, damit ein Raspberry Pi nicht überlastet wird. */
  #serial<T>(task: () => Promise<T>): Promise<T> {
    if (this.#waiting >= MAX_WAITING) throw new TooManyAttempts(5);
    this.#waiting++;
    const run = this.#queue.then(task).finally(() => { this.#waiting--; });
    this.#queue = run.catch(() => {});
    return run;
  }

  async setup(password: unknown): Promise<void> {
    if (!this.needsSetup) throw new InputError('Es ist bereits ein Passwort festgelegt.');
    this.#checkStrength(password);
    await this.#serial(async () => {
      const hash = await hashPassword(password);
      if (!this.needsSetup) throw new InputError('Es ist bereits ein Passwort festgelegt.');
      this.#settings.set('password', hash);
    });
  }

  async login(password: unknown, client: string, now = Date.now()): Promise<boolean> {
    const entry = this.#failures.get(client);
    if (entry && entry.until > now) throw new TooManyAttempts(Math.ceil((entry.until - now) / 1000));
    const hash = this.#settings.get('password');
    if (!hash || typeof password !== 'string' || password.length > 500) return false;
    const ok = await this.#serial(() => verifyPassword(password, hash));
    if (ok) {
      this.#failures.delete(client);
      return true;
    }
    const count = (this.#failures.get(client)?.count ?? 0) + 1;
    const lock = count < FREE_ATTEMPTS ? 0 : Math.min(30_000 * 2 ** (count - FREE_ATTEMPTS), MAX_LOCK_MS);
    if (this.#failures.size > 1000) this.#failures.clear();
    this.#failures.set(client, { count, until: now + lock });
    return false;
  }

  async changePassword(current: unknown, next: unknown, client: string): Promise<boolean> {
    this.#checkStrength(next);
    if (!(await this.login(current, client))) return false;
    this.#settings.set('password', await this.#serial(() => hashPassword(next)));
    this.#db.prepare('DELETE FROM sessions').run();
    return true;
  }

  createSession(now = Date.now()): string {
    const token = newToken();
    this.#db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
    this.#db.prepare('INSERT INTO sessions (token_hash, created_at, expires_at) VALUES (?,?,?)').run(sha256(token), now, now + SESSION_MS);
    return token;
  }
  isValid(token: string | undefined, now = Date.now()): boolean {
    if (!token) return false;
    return this.#db.prepare('SELECT 1 FROM sessions WHERE token_hash = ? AND expires_at > ?').get(sha256(token), now) !== undefined;
  }
  endSession(token: string | undefined): void {
    if (token) this.#db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
  }
}
