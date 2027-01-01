import type { DatabaseSync } from 'node:sqlite';
import type { GroupView } from '../shared/types.ts';
import { transaction } from './db.ts';
import { InputError } from './hosts.ts';
import { cleanUrl } from './links.ts';

export interface CustomLink { id: number; name: string; url: string }

function cleanName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name) throw new InputError('Bitte einen Namen eintragen.');
  if (name.length > 60) throw new InputError('Der Name ist zu lang (höchstens 60 Zeichen).');
  return name;
}
function cleanLink(value: unknown): string {
  const url = typeof value === 'string' && value.trim() ? cleanUrl(value.slice(0, 2000)) : null;
  if (!url) throw new InputError('Der Link muss eine gültige http- oder https-Adresse sein.');
  return url;
}

/** Gruppen der Startseite und eigene Links */
export class Layout {
  #db: DatabaseSync;
  groups: GroupView[] = [];
  links: CustomLink[] = [];

  constructor(db: DatabaseSync) { this.#db = db; this.#reload(); }

  #reload(): void {
    this.groups = this.#db.prepare('SELECT id, name, position FROM groups ORDER BY position, id').all() as unknown as GroupView[];
    this.links = this.#db.prepare('SELECT id, name, url FROM links ORDER BY id').all() as unknown as CustomLink[];
  }

  addGroup(name: unknown): number {
    const id = this.#db.prepare('INSERT INTO groups (name, position) VALUES (?, (SELECT coalesce(max(position), 0) + 1 FROM groups))').run(cleanName(name)).lastInsertRowid;
    this.#reload();
    return Number(id);
  }
  renameGroup(id: number, name: unknown): void {
    if (!this.#db.prepare('UPDATE groups SET name = ? WHERE id = ?').run(cleanName(name), id).changes) throw new InputError('Diese Gruppe gibt es nicht mehr.');
    this.#reload();
  }
  removeGroup(id: number): void { this.#db.prepare('DELETE FROM groups WHERE id = ?').run(id); this.#reload(); }
  orderGroups(ids: unknown): void {
    if (!Array.isArray(ids)) throw new InputError('Ungültige Anfrage.');
    transaction(this.#db, () => ids.forEach((id, i) => this.#db.prepare('UPDATE groups SET position = ? WHERE id = ?').run(i + 1, Number(id))));
    this.#reload();
  }

  addLink(name: unknown, url: unknown): number {
    const id = this.#db.prepare('INSERT INTO links (name, url) VALUES (?, ?)').run(cleanName(name), cleanLink(url)).lastInsertRowid;
    this.#reload();
    return Number(id);
  }
  updateLink(id: number, patch: { name?: unknown; url?: unknown }): void {
    const old = this.links.find((l) => l.id === id);
    if (!old) throw new InputError('Diesen Link gibt es nicht mehr.');
    this.#db.prepare('UPDATE links SET name = ?, url = ? WHERE id = ?')
      .run(patch.name === undefined ? old.name : cleanName(patch.name), patch.url === undefined ? old.url : cleanLink(patch.url), id);
    this.#reload();
  }
  removeLink(id: number): void { this.#db.prepare('DELETE FROM links WHERE id = ?').run(id); this.#reload(); }
}
