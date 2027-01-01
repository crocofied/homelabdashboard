import type { DatabaseSync } from 'node:sqlite';
import type { NotificationSettings } from '../shared/types.ts';
import type { SecretBox } from './crypto.ts';
import { Settings } from './db.ts';
import { HostError, HttpClient, toHostError } from './http.ts';
import { log } from './log.ts';

export interface Message { title: string; message: string; priority: number; tags: string[] }
export interface NtfyInput { enabled: boolean; server: string; topic: string; token?: string | null }

interface Stored { enabled: boolean; server: string; topic: string; token: string | null }
const DEFAULTS: Stored = { enabled: false, server: 'https://ntfy.sh', topic: '', token: null };
const GIVE_UP_MS = 24 * 3600_000;
const SEND_TIMEOUT_MS = 10_000;

/** Versand über ntfy mit Warteschlange: Ist ntfy selbst gerade weg, geht keine Meldung verloren. */
export class Notifier {
  #db: DatabaseSync;
  #settings: Settings;
  #box: SecretBox;
  #flushing: Promise<void> | null = null;
  lastError: string | null = null;
  onChange: () => void = () => {};

  constructor(db: DatabaseSync, box: SecretBox) {
    this.#db = db;
    this.#settings = new Settings(db);
    this.#box = box;
  }

  #load(): Stored {
    const raw = this.#settings.get('ntfy');
    return raw ? { ...DEFAULTS, ...(JSON.parse(raw) as Stored) } : DEFAULTS;
  }

  get settings(): NotificationSettings {
    const { enabled, server, topic, token } = this.#load();
    return { enabled, server, topic, hasToken: token !== null };
  }
  get ready(): boolean {
    const s = this.#load();
    return s.enabled && s.topic !== '';
  }

  /** Token: undefined/'' = behalten, null = entfernen. Gibt einen Fehlertext oder die neuen Werte zurück. */
  #merge(input: NtfyInput): Stored {
    const old = this.#load();
    let server: URL;
    try { server = new URL(input.server.trim()); } catch { throw new HostError('protocol', 'Server-Adresse ist ungültig'); }
    if (!/^https?:$/.test(server.protocol) || server.username || server.password) {
      throw new HostError('protocol', 'Server-Adresse muss mit https:// oder http:// beginnen');
    }
    const topic = input.topic.trim();
    if (topic ? !/^[-_A-Za-z0-9]{1,64}$/.test(topic) : input.enabled) {
      throw new HostError('protocol', 'Topic: 1–64 Zeichen, nur Buchstaben, Ziffern, - und _');
    }
    let token = old.token;
    if (input.token === null) token = null;
    else if (input.token) token = this.#box.seal(input.token.trim(), 'ntfy');
    else if (token && old.server !== server.origin) {
      throw new HostError('protocol', 'Neue Server-Adresse: Bitte das Zugriffstoken neu eingeben oder entfernen');
    }
    return { enabled: input.enabled, server: server.origin, topic, token };
  }

  save(input: NtfyInput): void {
    this.#settings.set('ntfy', JSON.stringify(this.#merge(input)));
    this.lastError = null;
    this.#db.prepare('UPDATE outbox SET next_at = 0').run();
    this.onChange();
  }

  async test(input: NtfyInput): Promise<void> {
    await this.#send(this.#merge({ ...input, enabled: true }), {
      title: 'Testnachricht', message: 'Benachrichtigungen aus deiner Homelab-Zentrale kommen an.', priority: 3, tags: ['white_check_mark'],
    });
  }

  enqueue(message: Message, now = Date.now()): void {
    if (!this.ready) return;
    this.#db.prepare('INSERT INTO outbox (created_at, next_at, json) VALUES (?, 0, ?)').run(now, JSON.stringify(message));
  }

  flush(now = Date.now()): Promise<void> {
    return (this.#flushing ??= this.#flush(now).finally(() => { this.#flushing = null; }));
  }

  /** Vor dem Beenden: laufenden Versand abwarten, sonst käme die Nachricht nach dem Neustart noch einmal. */
  async settle(maxMs: number): Promise<void> {
    if (this.#flushing) await Promise.race([this.#flushing, new Promise<void>((r) => setTimeout(r, maxMs).unref())]);
  }

  async #flush(now: number): Promise<void> {
    this.#db.prepare('DELETE FROM outbox WHERE created_at < ?').run(now - GIVE_UP_MS);
    if (!this.ready) return;
    const settings = this.#load();
    const rows = this.#db.prepare('SELECT id, attempts, json FROM outbox WHERE next_at <= ? ORDER BY id LIMIT 50').all(now) as
      { id: number; attempts: number; json: string }[];
    for (const row of rows) {
      try {
        await this.#send(settings, JSON.parse(row.json) as Message);
        if (!this.#db.isOpen) return;
        this.#db.prepare('DELETE FROM outbox WHERE id = ?').run(row.id);
        this.#setError(null);
      } catch (err) {
        if (!this.#db.isOpen) return;
        const wait = Math.min(15_000 * 2 ** row.attempts, 5 * 60_000);
        // Alle weiteren warten mit, damit die Reihenfolge stimmt.
        this.#db.prepare('UPDATE outbox SET attempts = attempts + 1, next_at = ?').run(now + wait);
        this.#setError(toHostError(err).message);
        return;
      }
    }
  }

  #setError(message: string | null): void {
    if (message === this.lastError) return;
    this.lastError = message;
    if (message) log.warn(`ntfy: Versand fehlgeschlagen, wird wiederholt (${message})`);
    else log.info('ntfy: Versand funktioniert wieder');
    this.onChange();
  }

  async #send(settings: Stored, message: Message): Promise<void> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (settings.token) {
      const token = this.#box.open(settings.token, 'ntfy');
      if (!token) throw new HostError('auth', 'Zugriffstoken nicht lesbar – bitte neu eingeben (SECRET_KEY geändert?)');
      headers.Authorization = `Bearer ${token}`;
    }
    const client = new HttpClient(settings.server, null, SEND_TIMEOUT_MS);
    try {
      const res = await client.request('/', { method: 'POST', headers, body: JSON.stringify({ topic: settings.topic, ...message }) });
      if (res.status >= 200 && res.status < 300) return;
      if (res.status === 401 || res.status === 403) throw new HostError('auth', 'ntfy lehnt den Zugriff ab – Token und Topic-Rechte prüfen', res.status);
      if (res.status === 429) throw new HostError('http', 'ntfy: zu viele Nachrichten, Limit erreicht', 429);
      if (res.status >= 300 && res.status < 400) throw new HostError('protocol', 'ntfy leitet weiter – https:// statt http:// eintragen?', res.status);
      throw new HostError('http', `ntfy meldet Fehler ${res.status}`, res.status);
    } finally {
      client.close();
    }
  }
}
