import type { DatabaseSync } from 'node:sqlite';
import type { WatchdogSettings } from '../shared/types.ts';
import type { SecretBox } from './crypto.ts';
import { Settings } from './db.ts';
import { InputError } from './hosts.ts';
import { HostError, HttpClient, toHostError } from './http.ts';
import { log } from './log.ts';

interface Stored { enabled: boolean; url: string | null }
export interface WatchdogInput { enabled: boolean; url?: string | null }

const TIMEOUT_MS = 10_000;

/**
 * Totmannschalter: meldet sich regelmäßig bei einem Dienst außerhalb (healthchecks.io, Uptime Kuma …).
 * Bleibt das Lebenszeichen aus, schlägt dieser Dienst Alarm.
 */
export class Watchdog {
  #settings: Settings;
  #box: SecretBox;
  #intervalMs: number;
  #nextAt = 0;
  #sending = false;
  lastOkAt: number | null = null;
  error: string | null = null;
  onChange: () => void = () => {};

  constructor(db: DatabaseSync, box: SecretBox, intervalMs: number) {
    this.#settings = new Settings(db);
    this.#box = box;
    this.#intervalMs = intervalMs;
  }

  #load(): Stored { return JSON.parse(this.#settings.get('watchdog') ?? '{"enabled":false,"url":null}') as Stored; }
  #url(stored = this.#load()): string | null { return stored.url ? this.#box.open(stored.url, 'watchdog') : null; }

  get settings(): WatchdogSettings {
    const stored = this.#load();
    const url = this.#url(stored);
    return {
      enabled: stored.enabled, hasUrl: stored.url !== null, host: url ? new URL(url).host : null,
      intervalSeconds: this.#intervalMs / 1000, lastOkAt: this.lastOkAt, error: stored.enabled ? this.error : null,
    };
  }

  #resolve(input: WatchdogInput): string {
    if (!input.url) {
      const url = this.#url();
      if (!url) throw new InputError('Bitte die Ping-Adresse eintragen.');
      return url;
    }
    const text = input.url.trim();
    if (text.length > 1000 || !URL.canParse(text) || !/^https?:\/\//i.test(text)) throw new InputError('Die Ping-Adresse muss mit https:// oder http:// beginnen.');
    return text;
  }

  save(input: WatchdogInput): void {
    const url = input.url === null ? null : input.enabled || input.url ? this.#resolve(input) : this.#url();
    if (input.enabled && !url) throw new InputError('Bitte die Ping-Adresse eintragen.');
    this.#settings.set('watchdog', JSON.stringify({ enabled: input.enabled, url: url ? this.#box.seal(url, 'watchdog') : null } satisfies Stored));
    this.error = null;
    this.#nextAt = 0;
    this.onChange();
  }

  test(input: WatchdogInput): Promise<void> { return this.#ping(this.#resolve(input)); }

  /** `healthy`: Läuft die Überwachung wirklich noch? Ein hängendes Dashboard soll sich nicht gesund melden. */
  async tick(healthy: boolean, now = Date.now()): Promise<void> {
    if (this.#sending || now < this.#nextAt || !healthy) return;
    const stored = this.#load();
    if (!stored.enabled) return;
    this.#sending = true;
    this.#nextAt = now + this.#intervalMs;
    let error: string | null = null;
    try {
      const url = this.#url(stored);
      if (!url) throw new HostError('auth', 'Ping-Adresse nicht lesbar – bitte neu eintragen (SECRET_KEY geändert?)');
      await this.#ping(url);
      this.lastOkAt = Date.now();
    } catch (err) {
      error = toHostError(err).message;
    } finally {
      this.#sending = false;
    }
    if (error === this.error) return;
    this.error = error;
    if (error) log.warn(`Totmannschalter: Lebenszeichen fehlgeschlagen (${error})`);
    this.onChange();
  }

  async #ping(url: string): Promise<void> {
    const client = new HttpClient(url, null, TIMEOUT_MS);
    try {
      const { status } = await client.request(url);
      if (status < 200 || status >= 300) throw new HostError('http', `Der Dienst antwortet mit Status ${status} – stimmt die Adresse?`, status);
    } finally {
      client.close();
    }
  }
}
