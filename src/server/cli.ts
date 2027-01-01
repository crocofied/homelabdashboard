// Wartung: node src/server/cli.ts backup > datei.db | restore < datei.db | reset-password
import { createReadStream, existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';

const dataDir = process.env.DATA_DIR ?? './data';
const file = join(dataDir, 'homelab.db');
const fail = (message: string): never => { console.error(message); process.exit(1); };

switch (process.argv[2]) {
  case 'backup': {
    if (!existsSync(file)) fail(`Keine Datenbank gefunden: ${file}`);
    const dir = mkdtempSync(join(tmpdir(), 'backup-'));
    const copy = join(dir, 'copy.db');
    try {
      // VACUUM INTO liefert auch im laufenden Betrieb eine vollständige, in sich stimmige Kopie.
      const db = new DatabaseSync(file);
      db.prepare('VACUUM INTO ?').run(copy);
      db.close();
      await pipeline(createReadStream(copy), process.stdout);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    break;
  }
  case 'restore': {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    const incoming = join(dataDir, 'restore.tmp');
    writeFileSync(incoming, Buffer.concat(chunks), { mode: 0o600 });
    try {
      const db = new DatabaseSync(incoming, { readOnly: true });
      const check = db.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      const ok = check.integrity_check === 'ok' && db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'hosts'").get();
      db.close();
      if (!ok) throw new Error('keine gültige Sicherung');
    } catch {
      rmSync(incoming, { force: true });
      fail('Abgebrochen: Die Datei ist keine gültige Sicherung. Es wurde nichts verändert.');
    }
    for (const suffix of ['-wal', '-shm']) rmSync(file + suffix, { force: true });
    if (existsSync(file)) renameSync(file, `${file}.vorher`);
    renameSync(incoming, file);
    console.error('Wiederhergestellt. Der vorherige Stand liegt als homelab.db.vorher daneben.');
    break;
  }
  case 'reset-password': {
    if (!existsSync(file)) fail(`Keine Datenbank gefunden: ${file}`);
    const db = new DatabaseSync(file);
    db.exec("PRAGMA busy_timeout = 5000; DELETE FROM settings WHERE key = 'password'; DELETE FROM sessions;");
    // Wer das Passwort zurücksetzt, will auch unbekannte oder verlorene Passkeys loswerden.
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'passkeys'").get()) db.exec('DELETE FROM passkeys');
    db.close();
    console.error('Passwort und Passkeys entfernt. Öffne das Dashboard jetzt und lege sofort ein neues fest.');
    break;
  }
  default:
    fail('Befehle: backup, restore, reset-password');
}
