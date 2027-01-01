import type { DatabaseSync } from 'node:sqlite';
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { PasskeyView } from '../shared/types.ts';
import { InputError } from './hosts.ts';

const CHALLENGE_MS = 5 * 60_000;
const MAX_CHALLENGES = 200;

interface Row {
  id: string; public_key: string; counter: number; transports: string; name: string; rp_id: string; created_at: number; last_used_at: number | null;
}
export interface Site { origin: string; rpId: string }

/** Passkeys gibt es nur über HTTPS mit einem Namen; localhost ist die einzige Ausnahme der Browser. */
export function siteFor(origin: string | undefined): Site | null {
  if (!origin || !URL.canParse(origin)) return null;
  const url = new URL(origin);
  const isIp = /^[\d.]+$/.test(url.hostname) || url.hostname.startsWith('[');
  if (isIp || (url.protocol !== 'https:' && url.hostname !== 'localhost')) return null;
  return { origin: url.origin, rpId: url.hostname };
}

export class Passkeys {
  #db: DatabaseSync;
  #challenges = new Map<string, { purpose: 'register' | 'login'; until: number }>();

  constructor(db: DatabaseSync) { this.#db = db; }

  #rows(): Row[] { return this.#db.prepare('SELECT * FROM passkeys ORDER BY created_at').all() as unknown as Row[]; }
  list(): PasskeyView[] {
    return this.#rows().map((r) => ({ id: r.id, name: r.name, rpId: r.rp_id, createdAt: r.created_at, lastUsedAt: r.last_used_at }));
  }
  existsFor(hostname: string): boolean { return this.#db.prepare('SELECT 1 FROM passkeys WHERE rp_id = ?').get(hostname) !== undefined; }
  remove(id: string): void { this.#db.prepare('DELETE FROM passkeys WHERE id = ?').run(id); }

  #remember(challenge: string, purpose: 'register' | 'login'): void {
    const now = Date.now();
    for (const [key, c] of this.#challenges) if (c.until < now) this.#challenges.delete(key);
    if (this.#challenges.size >= MAX_CHALLENGES) this.#challenges.delete(this.#challenges.keys().next().value!);
    this.#challenges.set(challenge, { purpose, until: now + CHALLENGE_MS });
  }
  /** Jede Aufgabe gilt genau einmal und nur für ihren Zweck. */
  #consume(purpose: 'register' | 'login') {
    return (challenge: string): boolean => {
      const entry = this.#challenges.get(challenge);
      this.#challenges.delete(challenge);
      return entry !== undefined && entry.purpose === purpose && entry.until >= Date.now();
    };
  }

  async registrationOptions(site: Site) {
    const options = await generateRegistrationOptions({
      rpName: 'Homelab-Zentrale', rpID: site.rpId, userName: 'admin', userDisplayName: 'Homelab-Zentrale', userID: new TextEncoder().encode('homelab-admin'),
      attestationType: 'none', authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      excludeCredentials: this.#rows().filter((r) => r.rp_id === site.rpId).map((r) => ({ id: r.id, transports: JSON.parse(r.transports) as string[] })),
    });
    this.#remember(options.challenge, 'register');
    return options;
  }

  async register(site: Site, name: unknown, response: RegistrationResponseJSON): Promise<void> {
    const result = await verifyRegistrationResponse({
      response, expectedChallenge: this.#consume('register'), expectedOrigin: site.origin, expectedRPID: site.rpId, requireUserVerification: true,
    }).catch(() => null);
    if (!result?.verified) throw new InputError('Der Passkey konnte nicht bestätigt werden. Bitte noch einmal versuchen.');
    const { credential } = result.registrationInfo;
    this.#db.prepare('INSERT INTO passkeys (id, public_key, counter, transports, name, rp_id, created_at) VALUES (?,?,?,?,?,?,?)').run(
      credential.id, Buffer.from(credential.publicKey).toString('base64'), credential.counter, JSON.stringify(credential.transports ?? []),
      (typeof name === 'string' && name.trim().slice(0, 60)) || 'Passkey', site.rpId, Date.now(),
    );
  }

  async loginOptions(site: Site) {
    const options = await generateAuthenticationOptions({ rpID: site.rpId, userVerification: 'required' });
    this.#remember(options.challenge, 'login');
    return options;
  }

  async login(site: Site, response: AuthenticationResponseJSON): Promise<boolean> {
    const row = this.#rows().find((r) => r.id === response?.id && r.rp_id === site.rpId);
    if (!row) return false;
    const result = await verifyAuthenticationResponse({
      response, expectedChallenge: this.#consume('login'), expectedOrigin: site.origin, expectedRPID: row.rp_id, requireUserVerification: true,
      credential: { id: row.id, publicKey: new Uint8Array(Buffer.from(row.public_key, 'base64')), counter: row.counter, transports: JSON.parse(row.transports) as string[] },
    }).catch(() => null);
    if (!result?.verified) return false;
    this.#db.prepare('UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?').run(result.authenticationInfo.newCounter, Date.now(), row.id);
    return true;
  }
}
