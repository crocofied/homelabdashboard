import type { DatabaseSync } from 'node:sqlite';
import type { HostAddress, HostInput, HostType } from '../shared/types.ts';
import type { SecretBox } from './crypto.ts';
import { transaction } from './db.ts';
import { normalizeFingerprint } from './http.ts';
import type { SourceConfig } from './sources/types.ts';

export interface HostRecord {
  id: number;
  type: HostType;
  name: string;
  addresses: HostAddress[];
  tokenId: string | null;
  sealedSecret: string | null;
  actionsEnabled: boolean;
  muted: boolean;
  /** 'auto', 'none' oder Schlüssel eines Nodes/Gasts */
  parent: string;
}

/** Eingabefehler mit Text für die Oberfläche */
export class InputError extends Error {}

const DEFAULT_PORT: Record<HostType, string> = { proxmox: '8006', docker: '2375' };

export function normalizeAddress(type: HostType, raw: string): string {
  const text = raw.trim();
  const scheme = type === 'proxmox' ? 'https' : 'http';
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `${scheme}://${text}`);
  } catch {
    throw new InputError(`Adresse ist ungültig: "${text.slice(0, 100)}"`);
  }
  if (type === 'proxmox' && url.protocol !== 'https:') throw new InputError('Proxmox ist nur über https:// erreichbar.');
  if (!/^https?:$/.test(url.protocol)) throw new InputError('Die Adresse muss mit http:// oder https:// beginnen.');
  if (url.username || url.password) throw new InputError('Die Adresse darf keine Zugangsdaten enthalten.');
  if (!url.port) {
    // new URL() verwirft Standardports; nur ein ausdrücklich genannter bleibt 443 bzw. 80.
    const explicit = /:\/\/[^/]*:(443|80)(\/|$)/.exec(text.includes('://') ? text : `x://${text}`)?.[1];
    if (explicit) return `${url.protocol}//${url.hostname}:${explicit}`;
    url.port = DEFAULT_PORT[type];
  }
  return `${url.protocol}//${url.host}`;
}

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') throw new InputError(`${field} fehlt.`);
  const trimmed = value.trim();
  if (!trimmed) throw new InputError(`${field} fehlt.`);
  if (trimmed.length > max) throw new InputError(`${field} ist zu lang (höchstens ${max} Zeichen).`);
  return trimmed;
}

export class HostStore {
  #db: DatabaseSync;
  #box: SecretBox;
  constructor(db: DatabaseSync, box: SecretBox) { this.#db = db; this.#box = box; }

  list(): HostRecord[] {
    return (this.#db.prepare('SELECT * FROM hosts ORDER BY id').all() as Record<string, unknown>[]).map((r) => ({
      id: r.id as number, type: r.type as HostType, name: r.name as string,
      addresses: JSON.parse(r.addresses as string) as HostAddress[],
      tokenId: r.token_id as string | null, sealedSecret: r.secret as string | null,
      actionsEnabled: r.actions_enabled === 1, muted: r.muted === 1, parent: r.parent as string,
    }));
  }
  get(id: number): HostRecord | null { return this.list().find((h) => h.id === id) ?? null; }

  /** Prüft Eingaben; der Token bleibt dabei im Klartext und wird erst beim Speichern verschlüsselt. */
  validate(input: HostInput): { record: Omit<HostRecord, 'id' | 'sealedSecret'>; secret: string | null; existing: HostRecord | null } {
    const type = input.type;
    if (type !== 'proxmox' && type !== 'docker') throw new InputError('Unbekannter Host-Typ.');
    const existing = input.id ? this.get(input.id) : null;
    if (input.id && !existing) throw new InputError('Diesen Host gibt es nicht mehr.');
    if (existing && existing.type !== type) throw new InputError('Der Typ eines Hosts lässt sich nicht ändern.');

    if (!Array.isArray(input.addresses) || !input.addresses.length) throw new InputError('Mindestens eine Adresse ist nötig.');
    if (input.addresses.length > (type === 'docker' ? 1 : 16)) throw new InputError('Zu viele Adressen.');
    const addresses = input.addresses.map((a) => {
      const url = normalizeAddress(type, text(a.url, 'Adresse', 300));
      const fingerprint = a.fingerprint?.trim() ? normalizeFingerprint(a.fingerprint) : null;
      if (a.fingerprint?.trim() && !fingerprint) throw new InputError('Der Fingerprint muss ein SHA-256-Wert mit 64 Hex-Zeichen sein.');
      if (fingerprint && !url.startsWith('https:')) throw new InputError('Ein Fingerprint ist nur bei https:// sinnvoll.');
      return { url, fingerprint };
    });
    if (new Set(addresses.map((a) => a.url)).size !== addresses.length) throw new InputError('Eine Adresse ist doppelt eingetragen.');

    let tokenId: string | null = null;
    let secret: string | null = null;
    if (type === 'proxmox') {
      const given = input.secret?.trim() || null;
      tokenId = text(input.tokenId, 'Token-ID', 200);
      if (!/^[^\s@!=]+@[^\s@!=]+![A-Za-z][A-Za-z0-9._-]*$/.test(tokenId)) {
        throw new InputError('Die Token-ID hat die Form benutzer@pve!tokenname.');
      }
      if (given) {
        if (!/^[\x21-\x7e]{8,200}$/.test(given)) throw new InputError('Das Secret enthält ungültige Zeichen oder ist zu kurz.');
        secret = given;
      } else {
        if (!existing?.sealedSecret) throw new InputError('Das Secret fehlt.');
        // Ein gespeicherter Token darf nicht an eine neue Gegenstelle gehen, ohne dass du ihn erneut eingibst.
        const known = new Set(existing.addresses.map((a) => a.url));
        if (addresses.some((a) => !known.has(a.url))) throw new InputError('Neue Adresse: Bitte das Secret erneut eingeben.');
        secret = this.#box.open(existing.sealedSecret, `host:${existing.id}`);
        if (!secret) throw new InputError('Das gespeicherte Secret ist nicht lesbar (SECRET_KEY geändert?). Bitte neu eingeben.');
      }
    }

    const parent = type === 'docker' ? (input.parent ?? existing?.parent ?? 'auto') : 'auto';
    if (!/^(auto|none|p\d+\/(node|guest)\/.{1,100})$/.test(parent)) throw new InputError('Ungültige Zuordnung.');
    return {
      record: {
        type, name: text(input.name, 'Name', 60), addresses, tokenId,
        actionsEnabled: input.actionsEnabled ?? existing?.actionsEnabled ?? false,
        muted: input.muted ?? existing?.muted ?? false,
        parent,
      },
      secret, existing,
    };
  }

  save(input: HostInput): number {
    const { record: r, secret, existing } = this.validate(input);
    const clash = this.list().find((h) => h.id !== existing?.id && h.addresses.some((a) => r.addresses.some((b) => b.url === a.url)));
    if (clash) throw new InputError(`Diese Adresse ist schon bei "${clash.name}" eingetragen.`);
    return transaction(this.#db, () => {
      const values = [r.name, JSON.stringify(r.addresses), r.tokenId, Number(r.actionsEnabled), Number(r.muted), r.parent];
      let id = existing?.id;
      if (id) {
        this.#db.prepare('UPDATE hosts SET name=?, addresses=?, token_id=?, actions_enabled=?, muted=?, parent=? WHERE id=?').run(...values, id);
      } else {
        id = Number(this.#db.prepare('INSERT INTO hosts (name, addresses, token_id, actions_enabled, muted, parent, type) VALUES (?,?,?,?,?,?,?)')
          .run(...values, r.type).lastInsertRowid);
      }
      this.#db.prepare('UPDATE hosts SET secret=? WHERE id=?').run(secret ? this.#box.seal(secret, `host:${id}`) : null, id);
      return id;
    });
  }

  remove(id: number): void {
    transaction(this.#db, () => {
      this.#db.prepare('DELETE FROM hosts WHERE id=?').run(id);
      this.#db.prepare("DELETE FROM alert_states WHERE key = ? OR key LIKE ? OR key LIKE ?").run(`host:${id}`, `p${id}/%`, `d${id}/%`);
    });
  }

  sourceConfig(host: HostRecord, timeoutMs: number): SourceConfig {
    return {
      hostId: host.id, addresses: host.addresses, tokenId: host.tokenId, timeoutMs,
      secret: host.sealedSecret ? this.#box.open(host.sealedSecret, `host:${host.id}`) : null,
    };
  }
}
