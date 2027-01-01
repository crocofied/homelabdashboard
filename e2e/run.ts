// Prüft die Oberfläche im Demo-Modus mit einem echten Browser. Jeder Teil hat seinen eigenen Server, alle laufen gleichzeitig.
// Aufruf: npm run build && npm run e2e [-- --bilder <Ordner>] [--nur <Teil des Namens>]
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type Locator, type Page } from 'playwright';

const PASSWORD = 'demo-passwort-123';
const flag = process.argv.indexOf('--bilder');
const shots = flag > 0 ? process.argv[flag + 1]! : null;
const onlyFlag = process.argv.indexOf('--nur');
const only = onlyFlag > 0 ? process.argv[onlyFlag + 1]! : '';
if (shots) mkdirSync(shots, { recursive: true });
const shot = async (page: Page, name: string, fullPage = true) => { if (shots) await page.screenshot({ path: join(shots, `${name}.png`), fullPage }); };

interface Server { url: string; process: ChildProcess; dir: string; log: () => string }

function startServer(dir = mkdtempSync(join(tmpdir(), 'homelab-e2e-')), port = '0', env: Record<string, string> = {}): Promise<Server> {
  const child = spawn(process.execPath, ['src/server/main.ts'], {
    env: { ...process.env, DEMO: '1', DATA_DIR: dir, PORT: port, POLL_SECONDS: '1', TIMEOUT_SECONDS: '1', ALERT_DELAY_SECONDS: '5', RECOVER_SECONDS: '1', PROBE_SECONDS: '1', PING_SECONDS: '1', ...env },
  });
  let log = '';
  return new Promise((resolve, reject) => {
    child.on('exit', (code) => reject(new Error(`Server beendet (${code}): ${log}`)));
    child.stdout.on('data', (chunk: Buffer) => {
      log += chunk.toString();
      const match = /läuft auf (http:\S+)/.exec(log);
      if (match) resolve({ url: match[1]!, process: child, dir, log: () => log });
    });
    child.stderr.on('data', (chunk: Buffer) => { log += chunk.toString(); });
  });
}
const stopServer = (s: Server) => new Promise<void>((r) => { s.process.removeAllListeners('exit'); s.process.on('exit', () => r()); s.process.kill('SIGTERM'); });

const setup = async (page: Page, url: string) => {
  await page.goto(url);
  await page.getByLabel('Passwort', { exact: true }).fill(PASSWORD);
  await page.getByLabel('Passwort wiederholen').fill(PASSWORD);
  await page.getByRole('button', { name: 'Passwort speichern' }).click();
  await page.getByRole('heading', { name: /Alles läuft|Problem/ }).waitFor();
  await page.getByText('jellyfin', { exact: false }).first().waitFor();
};
const go = (page: Page, name: string) => page.getByRole('navigation').getByRole('link', { name: new RegExp(`^${name}`) }).click();
const demo = async (page: Page, label: string | RegExp) => {
  await page.getByRole('button', { name: 'Demo' }).click();
  const panel = page.getByRole('dialog', { name: 'Demo-Steuerung' });
  await panel.getByText(label).click();
  await page.waitForTimeout(150);
  await panel.getByRole('button', { name: 'Schließen' }).click();
};
const tile = (page: Page, name: string) => page.locator('.tile', { hasText: name });
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

type Part = (page: Page, server: Server) => Promise<void>;
const parts: Record<string, Part> = {
  async 'Anmeldung, Startseite, Anpassen'(page, { url }) {
    await page.goto(url);
    await page.getByLabel('Passwort', { exact: true }).fill(PASSWORD);
    await page.getByLabel('Passwort wiederholen').fill('etwas anderes');
    await page.getByRole('button', { name: 'Passwort speichern' }).click();
    await page.getByText('stimmen nicht überein').waitFor();
    await shot(page, 'passwort');
    await setup(page, url);
    await shot(page, 'start');
    assert.equal(await page.getByRole('heading', { level: 1 }).innerText(), 'Alles läuft');
    assert.equal(await tile(page, 'jellyfin').getByRole('link').getAttribute('href'), 'http://100.64.0.21:8096');
    assert.equal(await tile(page, 'immich database').count(), 0, 'Datenbank ist ausgeblendet');

    await page.keyboard.press('/');
    await page.keyboard.type('immich');
    assert.equal(await page.locator('.tile').count(), 3, 'Suche findet auch Ausgeblendete');
    await page.getByLabel('Dienst suchen').fill('');

    await page.getByRole('button', { name: 'jellyfin: zu Favoriten' }).click();
    await page.getByRole('heading', { name: 'Favoriten' }).waitFor();
    await page.getByRole('button', { name: 'jellyfin: Details' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByText('Name, Icon und Link anpassen').click();
    await dialog.getByLabel('Name').fill('Filme');
    await dialog.getByLabel('Icon').fill('plex');
    await dialog.getByRole('button', { name: 'Plex', exact: true }).click();
    await dialog.getByLabel('Link', { exact: true }).selectOption('custom');
    await dialog.getByLabel('Eigener Link').fill('javascript:alert(1)');
    await dialog.getByRole('button', { name: 'Anpassungen speichern' }).click();
    await dialog.getByText('gültige http- oder https-Adresse').waitFor();
    await dialog.getByLabel('Eigener Link').fill('100.64.0.21:7878');
    await dialog.getByRole('button', { name: 'Anpassungen speichern' }).click();
    await dialog.getByText('Stummschalten').click();
    await dialog.getByText('Originalname').waitFor();
    await shot(page, 'details', false);
    await dialog.getByRole('button', { name: 'Schließen' }).click();
    await demo(page, 'jellyfin neu erstellen');
    await page.waitForTimeout(1_500);
    await page.reload();
    const renamed = tile(page, 'Filme');
    await renamed.waitFor();
    assert.equal(await renamed.getByRole('link').getAttribute('href'), 'http://100.64.0.21:7878');
    const icon = /\/icons\/plex\.svg/.exec(await renamed.locator('.service-icon').evaluate((e) => getComputedStyle(e).maskImage));
    assert.ok(icon, 'Icon ist Plex');
    assert.equal((await page.request.get(url + icon[0])).headers()['content-type'], 'image/svg+xml');
    assert.ok(await page.evaluate(() => document.fonts.check('16px Geist')), 'Schrift lädt');
    await renamed.getByTitle('Stummgeschaltet').waitFor();

    await tile(page, 'pihole').getByRole('button', { name: /Details und/ }).click();
    await dialog.getByText('Auf der Startseite zeigen').click();
    await dialog.getByRole('button', { name: 'Schließen' }).click();
    await tile(page, 'pihole').waitFor({ state: 'detached' });
  },

  async 'Details als Spalte und als Fenster'(page, { url }) {
    await setup(page, url);
    const modal = () => page.evaluate(() => document.querySelector('dialog[open]')?.matches(':modal') ?? null);
    const names = page.getByRole('button', { name: /^sonarr: Details/ });
    await page.getByRole('heading', { name: 'Letzte Ausfälle' }).waitFor();
    await names.click();
    await page.getByRole('dialog', { name: 'sonarr' }).waitFor();
    assert.equal(await modal(), false, 'neben der Seite, die bedienbar bleibt');
    await page.getByRole('button', { name: /^radarr: Details/ }).click();
    await page.getByRole('dialog', { name: 'radarr' }).waitFor();
    assert.equal(await page.getByRole('dialog').count(), 1);
    await page.getByRole('dialog').getByText('Favorit').click();
    await page.getByRole('heading', { name: 'Favoriten' }).waitFor();
    // Escape schließt erst die Rückfrage, dann die Spalte
    await page.getByRole('dialog').getByRole('button', { name: /Stoppen/ }).click();
    await page.getByRole('dialog', { name: 'radarr stoppen?' }).waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('dialog', { name: 'radarr stoppen?' }).waitFor({ state: 'detached' });
    await page.getByRole('dialog', { name: 'radarr' }).waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'radarr: Details und Bearbeiten'); // Fokus kehrt zurück
    for (const width of [1180, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      for (const name of ['Infrastruktur', 'Start']) {
        await go(page, name);
        await page.getByRole('button', { name: name === 'Start' ? /^sonarr: Details/ : 'sonarr', exact: name !== 'Start' }).click();
        await page.waitForTimeout(200);
        assert.ok((await overflow(page)) <= 0, `${name} mit Spalte bei ${width}px`);
        await shot(page, `spalte-${name.toLowerCase()}-${width}`, false);
      }
    }
    await page.setViewportSize({ width: 1000, height: 900 });
    await page.waitForFunction(() => document.querySelector('dialog[open]')?.matches(':modal'));
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    await page.getByRole('heading', { name: 'Alles läuft' }).waitFor();
  },

  async 'Infrastruktur und Aktionen'(page, { url }) {
    await setup(page, url);
    await go(page, 'Infrastruktur');
    const guest = page.locator('.guest', { hasText: 'docker-media' });
    await guest.locator('.docker').getByRole('button', { name: 'sonarr', exact: true }).waitFor();
    await page.getByRole('heading', { name: 'Außerhalb von Proxmox' }).waitFor();
    assert.ok((await guest.getByText(/^\d+ %$/).count()) >= 3, 'Auslastung sichtbar');
    const load = page.locator('.container-row', { hasText: 'sonarr' }).locator('.container-load');
    await page.waitForFunction(() => /[\d,]+ %\s*\d+ MB/.test([...document.querySelectorAll('.container-load')].map((e) => e.textContent).join('|')));
    assert.match(await load.innerText(), /^[\d,]+ %\s+\d+ MB$/);
    await page.locator('.storage', { hasText: 'nas-backup' }).getByText('81 %').waitFor();
    await page.locator('.storage', { hasText: 'nas-backup' }).getByRole('button').click();
    await page.getByRole('dialog').getByText('nfs').waitFor();
    assert.equal(await page.getByRole('dialog').getByText('Ausstattung').count(), 0);
    await page.getByRole('dialog').getByRole('button', { name: 'Schließen' }).click();
    await shot(page, 'infrastruktur');
    assert.equal(await page.getByRole('button', { name: 'zigbee2mqtt' }).count(), 1);
    assert.equal(await page.locator('.docker', { hasText: 'raspberrypi' }).getByRole('button', { name: /Stoppen|Neu starten/ }).count(), 0, 'Aktionen sind standardmäßig aus');

    await guest.getByRole('button', { name: 'docker-media zuklappen' }).first().click();
    await page.reload();
    await guest.getByRole('button', { name: 'sonarr', exact: true }).waitFor({ state: 'detached' });
    await guest.getByRole('button', { name: 'docker-media aufklappen' }).first().click();

    const row = page.locator('.container-row', { hasText: 'grafana' });
    await row.getByRole('button', { name: /Stoppen/ }).click();
    const confirm = page.getByRole('dialog');
    await confirm.getByText('keinen Alarm').waitFor();
    await confirm.getByRole('button', { name: 'Abbrechen' }).click();
    assert.match(await row.innerText(), /Läuft/);
    await row.getByRole('button', { name: /Stoppen/ }).click();
    await confirm.getByRole('button', { name: 'Stoppen' }).click();
    await page.getByText('grafana gestoppt').waitFor();
    await row.getByText('Von dir gestoppt').waitFor();
    await row.getByRole('button', { name: /Starten/ }).click();
    await confirm.getByRole('button', { name: 'Starten' }).click();
    await row.getByText('Läuft').waitFor();

    await guest.locator('.machine-row').getByRole('button', { name: /Stoppen/ }).click();
    await confirm.getByText('Darauf laufen 6 Container').waitFor();
    await shot(page, 'bestaetigung', false);
    await confirm.getByRole('button', { name: 'Stoppen' }).click();
    await guest.locator('.machine-row').getByText('Von dir gestoppt').waitFor();
    await guest.locator('.docker-head').getByText('Nicht erreichbar').waitFor();
    await page.waitForTimeout(6_500);
    await page.getByRole('button', { name: 'Demo' }).click();
    await page.getByText('Noch keine.').waitFor();
    await page.getByRole('button', { name: 'Schließen' }).click();
    await guest.locator('.machine-row').getByRole('button', { name: /Starten/ }).click();
    await confirm.getByRole('button', { name: 'Starten' }).click();
    await guest.locator('.container-row', { hasText: 'sonarr' }).getByText('Läuft').waitFor();
  },

  async 'Einstellungen: Hosts, ntfy, Passwort'(page, { url, log }) {
    await setup(page, url);
    await go(page, 'Einstellungen');
    await page.getByRole('heading', { name: 'Totmannschalter' }).waitFor();
    await shot(page, 'einstellungen');
    const dialog = page.getByRole('dialog');
    await page.getByRole('button', { name: 'Docker-Host', exact: true }).click();
    await dialog.getByLabel('Name').fill('nas');
    await dialog.getByLabel('Adresse').fill('100.64.0.77');
    await dialog.getByRole('button', { name: 'Verbindung testen' }).click();
    await dialog.getByText('Verbindung abgelehnt').first().waitFor();
    await dialog.getByLabel('Adresse').fill('100.64.0.32');
    await dialog.getByRole('button', { name: 'Verbindung testen' }).click();
    await dialog.getByText(/2 Container gefunden.*Aktionen: möglich/).waitFor();
    await dialog.getByRole('button', { name: 'Speichern' }).click();
    await page.locator('.host-list li', { hasText: 'nas' }).waitFor();

    // Proxmox: Node "mini" entfernen und mit unbekanntem Zertifikat neu eintragen
    await page.locator('.host-list li', { hasText: 'mini' }).getByRole('button').click();
    await dialog.getByRole('button', { name: 'Entfernen …' }).click();
    await dialog.getByRole('button', { name: 'Host entfernen' }).click();
    await page.locator('.host-list li', { hasText: 'mini' }).waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'Proxmox-Host', exact: true }).click();
    await dialog.getByLabel('Name').fill('mini neu');
    await dialog.getByLabel('Adresse').fill('100.64.0.13');
    await dialog.getByLabel('Token-ID').fill('homelab@pve!dashboard');
    await dialog.getByLabel('Secret').fill('voellig-falsches-secret');
    await dialog.getByRole('button', { name: 'Verbindung testen' }).click();
    await dialog.getByText('selbstsigniertes Zertifikat').waitFor();
    await shot(page, 'fingerprint', false);
    await dialog.getByRole('button', { name: 'Stimmt überein, übernehmen' }).click();
    await dialog.getByText('Token wird abgelehnt').first().waitFor();
    await dialog.getByLabel('Secret').fill('demo0000-1111-2222-3333-444455556666');
    await dialog.getByRole('button', { name: 'Verbindung testen' }).click();
    await dialog.getByText(/Proxmox erreichbar: 1 Node/).waitFor();
    await dialog.getByRole('button', { name: 'Speichern' }).click();
    await page.locator('.host-list li', { hasText: 'mini neu' }).waitFor();

    // Zuordnung von Hand ändern
    await page.locator('.host-list li', { hasText: 'raspberrypi' }).getByRole('button').click();
    await dialog.getByLabel('Läuft auf').selectOption({ label: 'LXC 200 backup' });
    await dialog.getByRole('button', { name: 'Speichern' }).click();
    await dialog.waitFor({ state: 'detached' });
    await go(page, 'Infrastruktur');
    await page.locator('.guest', { hasText: 'backup' }).getByText('zigbee2mqtt').first().waitFor();

    await go(page, 'Einstellungen');
    await page.getByRole('button', { name: 'Zufällig' }).click();
    assert.match(await page.getByLabel('Topic').inputValue(), /^homelab-[a-z0-9]{20,}$/);
    await page.getByLabel('Zugriffstoken').fill('tk_browser_geheim');
    await page.getByRole('button', { name: 'Testnachricht senden' }).click();
    await page.getByText('Testnachricht gesendet').waitFor();
    const panel = page.locator('.panel', { hasText: 'Benachrichtigungen' });
    await panel.getByRole('button', { name: 'Speichern' }).click();
    await page.getByText('Benachrichtigungen gespeichert').waitFor();

    await page.getByLabel('Aktuelles Passwort').fill('falsch');
    await page.getByLabel('Neues Passwort', { exact: true }).fill('neues-passwort-123');
    await page.getByLabel('Neues Passwort wiederholen').fill('neues-passwort-123');
    await page.getByRole('button', { name: 'Passwort ändern' }).click();
    await page.getByText('aktuelle Passwort ist falsch').waitFor();
    await page.getByLabel('Aktuelles Passwort').fill(PASSWORD);
    await page.getByRole('button', { name: 'Passwort ändern' }).click();
    await page.getByText('Passwort geändert').waitFor();
    await page.getByRole('button', { name: 'Abmelden' }).click();
    await page.getByRole('button', { name: 'Anmelden' }).waitFor();
    await page.getByLabel('Passwort').fill('neues-passwort-123');
    await page.getByRole('button', { name: 'Anmelden' }).click();
    await page.getByRole('heading', { level: 1 }).waitFor();
    assert.ok(!/demo0000|tk_browser|falsches-secret|passwort-123/.test(log()), 'Log enthält keine Geheimnisse');
    assert.ok(!/demo0000|tk_browser/.test(await (await page.request.get(`${url}/api/state`)).text()), 'API liefert keine Geheimnisse');
  },

  async 'Ausfälle, Live-Anzeige, Meldungen'(page, { url }) {
    await setup(page, url);
    await demo(page, 'Container grafana stürzt ab');
    await tile(page, 'grafana').getByText('Gestoppt').waitFor();
    await page.getByRole('heading', { name: '1 Problem' }).waitFor();
    await demo(page, 'Docker-Host docker-media hängt');
    await tile(page, 'sonarr').getByText(/Nicht erreichbar/).waitFor();
    assert.match(await tile(page, 'sonarr').innerText(), /Nicht erreichbar\s+Stand \d\d:\d\d Uhr/);
    await page.locator('.problem-card', { hasText: 'docker-media' }).getByText('Letzte Daten').waitFor();
    await demo(page, 'Healthcheck von paperless');
    await tile(page, 'paperless').getByText('Fehlerhaft').waitFor();
    const dots = await page.locator('.dot').evaluateAll((all) => all.map((d) => Math.max(d.getBoundingClientRect().width, d.getBoundingClientRect().height)));
    assert.ok(dots.length > 0 && Math.max(...dots) <= 13, `Statuspunkte sind klein (größter: ${Math.max(...dots)}px)`);
    await shot(page, 'ausfall');
    await demo(page, 'Neuen Container');
    await tile(page, 'homarr-test-1').waitFor();
    await demo(page, 'uptime-kuma löschen');
    await tile(page, 'uptime-kuma').waitFor({ state: 'detached' });

    await page.getByRole('button', { name: 'Demo' }).click();
    const messages = page.locator('.messages li strong');
    await page.waitForFunction(() => document.querySelectorAll('.messages li').length >= 3, null, { timeout: 15_000 });
    assert.deepEqual((await messages.allInnerTexts()).sort(), ['docker-media nicht erreichbar', 'grafana ausgefallen', 'paperless ausgefallen'], 'ein Host = eine Meldung');
    await shot(page, 'demo', false);
    await page.getByText('Container grafana stürzt ab').click();
    await page.getByText('Docker-Host docker-media hängt').click();
    await page.getByText('grafana läuft wieder').waitFor();
    await page.getByText('docker-media läuft wieder').waitFor();
    await page.getByRole('button', { name: 'Schließen' }).click();
    await tile(page, 'sonarr').getByText('Läuft').waitFor();

    await demo(page, 'Node pve1 fällt aus');
    await go(page, 'Infrastruktur');
    await page.locator('.machine-row.node', { hasText: 'pve1' }).getByText('Offline').waitFor();
    await page.locator('.guest .machine-row', { hasText: 'pihole' }).getByText(/Nicht erreichbar, Stand/).waitFor();
    await shot(page, 'node-aus');
    await demo(page, 'Node pve1 fällt aus');
    await demo(page, 'Proxmox-Token wird ungültig');
    await page.getByText('Token wird abgelehnt').first().waitFor();
  },

  async 'Dashboard-Neustart und Verbindungsverlust'(page, server) {
    await setup(page, server.url);
    await page.getByRole('button', { name: 'pihole: zu Favoriten' }).click();
    await page.getByRole('heading', { name: 'Favoriten' }).waitFor();
    await stopServer(server);
    await page.getByText('Verbindung zum Dashboard verloren').waitFor();
    Object.assign(server, await startServer(server.dir, new URL(server.url).port));
    await page.getByText('Verbindung zum Dashboard verloren').waitFor({ state: 'detached', timeout: 20_000 });
    await page.getByRole('heading', { name: 'Favoriten' }).waitFor();
  },

  async 'Handy: nichts ragt heraus'(page, { url }) {
    for (const width of [360, 412, 820]) {
      await page.setViewportSize({ width, height: 800 });
      if (width === 360) await setup(page, url);
      for (const name of ['Start', 'Infrastruktur', 'Verlauf', 'Einstellungen']) {
        await go(page, name);
        await page.waitForTimeout(200);
        assert.ok((await overflow(page)) <= 0, `${name} bei ${width}px`);
        if (width === 412) await shot(page, `handy-${name.toLowerCase()}`, false);
      }
    }
    await page.setViewportSize({ width: 360, height: 800 });
    await go(page, 'Start');
    await page.getByRole('button', { name: 'Anordnen' }).click();
    assert.ok((await overflow(page)) <= 0, 'Anordnen bei 360px');
    await shot(page, 'handy-anordnen', false);
    await page.getByRole('button', { name: 'Fertig' }).click();
    await page.setViewportSize({ width: 412, height: 800 });
    await go(page, 'Infrastruktur');
    await page.getByRole('button', { name: 'docker-media', exact: true }).first().click();
    await page.getByRole('dialog').getByRole('button', { name: /Stoppen/ }).waitFor();
    await shot(page, 'handy-details', false);
  },
};

Object.assign(parts, {
  async 'Gruppen, Ziehen, eigene Links'(page, { url }) {
    await setup(page, url);
    const zone = (title: string) => page.getByRole('region', { name: title, exact: true });
    const order = async (title: string, expected: string[]) => {
      let names: string[] = [];
      for (let i = 0; i < 60 && names.join() !== expected.join(); i++) { await page.waitForTimeout(50); names = await zone(title).locator('.tile-name').allInnerTexts(); }
      assert.deepEqual(names, expected);
    };
    const middle = async (target: Locator) => { const b = (await target.boundingBox())!; return [b.x + b.width / 2, b.y + b.height / 2] as const; };
    const inZone = (title: string, name: string) => zone(title).locator('.tile', { hasText: name });

    await page.setViewportSize({ width: 1360, height: 1500 }); // alles im Bild, damit beim Ziehen nichts mitscrollt
    await page.getByRole('button', { name: 'Anordnen' }).click();
    // Maus: aus "Weitere Dienste" in die leere Gruppe, dann davor einsortieren
    for (const [name, target] of [['jellyfin', zone('Medien').locator('.drop-hint')], ['sonarr', inZone('Medien', 'jellyfin')]] as const) {
      await inZone('Weitere Dienste', name).scrollIntoViewIfNeeded();
      const from = await middle(inZone('Weitere Dienste', name));
      await page.mouse.move(...from);
      await page.mouse.down();
      await page.mouse.move(from[0] + 8, from[1] + 8);
      await page.mouse.move(...await middle(target), { steps: 12 });
      if (name === 'sonarr') await shot(page, 'anordnen', false);
      await page.mouse.up();
      await inZone('Medien', name).waitFor();
    }
    await order('Medien', ['sonarr', 'jellyfin']);

    // Tastatur: innerhalb der Gruppe und über deren Ende hinaus, der Fokus bleibt am Griff
    await page.getByRole('button', { name: 'sonarr verschieben' }).focus();
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'sonarr verschieben');
    await order('Medien', ['jellyfin', 'sonarr']);
    await page.keyboard.press('ArrowRight');
    await inZone('Smarthome', 'sonarr').waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'sonarr verschieben');

    // Finger: am Griff ziehen
    const cdp = await page.context().newCDPSession(page);
    const handle = page.getByRole('button', { name: 'sonarr verschieben' });
    const [hx, hy] = await middle(handle);
    const [tx, ty] = await middle(inZone('Medien', 'jellyfin'));
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', x = 0, y = 0) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
    await touch('touchStart', hx, hy);
    for (let i = 1; i <= 8; i++) await touch('touchMove', hx + ((tx - hx) * i) / 8, hy + ((ty - hy) * i) / 8);
    await touch('touchEnd');
    await inZone('Medien', 'sonarr').waitFor();
    await page.waitForTimeout(500);
    await order('Medien', ['sonarr', 'jellyfin']);

    // Am Rand scrollt die Seite mit: von ganz unten in die Favoriten ganz oben
    await page.setViewportSize({ width: 1360, height: 500 });
    await inZone('Weitere Dienste', 'zigbee2mqtt').scrollIntoViewIfNeeded();
    assert.ok(await page.evaluate(() => scrollY > 300));
    await page.mouse.move(...await middle(inZone('Weitere Dienste', 'zigbee2mqtt')));
    await page.mouse.down();
    await page.mouse.move(600, 20, { steps: 5 });
    await page.waitForFunction(() => scrollY === 0);
    await page.mouse.move(...await middle(zone('Favoriten').locator('.tiles')), { steps: 5 });
    await page.mouse.up();
    await inZone('Favoriten', 'zigbee2mqtt').waitFor();
    await page.setViewportSize({ width: 1360, height: 1500 });

    // Abbrechen mit Escape ändert nichts
    await page.mouse.move(...await middle(inZone('Medien', 'sonarr')));
    await page.mouse.down();
    await page.mouse.move(...await middle(zone('Smarthome').locator('.drop-hint')), { steps: 5 });
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await order('Medien', ['sonarr', 'jellyfin']);

    await page.getByLabel('Name der neuen Gruppe').fill('Büro');
    await page.getByRole('button', { name: 'Gruppe', exact: true }).click();
    await zone('Büro').waitFor();
    await page.getByLabel('Name der Gruppe Medien').fill('Filme und Serien');
    await page.keyboard.press('Enter');
    await zone('Filme und Serien').waitFor();
    await page.getByRole('button', { name: 'Gruppe Filme und Serien nach unten' }).click();
    await page.waitForFunction(() => [...document.querySelectorAll('.drop-zone')].map((z) => z.getAttribute('aria-label')).join() === 'Favoriten,Smarthome,Filme und Serien,Büro,Weitere Dienste');
    await page.getByRole('button', { name: 'Gruppe Büro löschen' }).click();
    await zone('Büro').waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'Fertig' }).click();
    await page.reload();
    const section = page.locator('section', { has: page.getByRole('heading', { name: 'Filme und Serien' }) });
    await section.first().waitFor();
    assert.deepEqual(await section.locator('.tile-name').allInnerTexts(), ['sonarr', 'jellyfin']);
    await shot(page, 'gruppen');

    await page.getByRole('button', { name: 'Eigener Link' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Name').fill('Drucker');
    await dialog.getByLabel('Adresse').fill('javascript:alert(1)');
    await dialog.getByRole('button', { name: 'Anlegen' }).click();
    await dialog.getByText('gültige http- oder https-Adresse').waitFor();
    await dialog.getByLabel('Adresse').fill('100.64.0.21:8096');
    await dialog.getByRole('button', { name: 'Anlegen' }).click();
    await tile(page, 'Drucker').getByText('Erreichbar').waitFor();
    assert.equal(await tile(page, 'Drucker').getByRole('link').getAttribute('href'), 'http://100.64.0.21:8096');
    await tile(page, 'Drucker').getByRole('button', { name: /Details und/ }).click();
    await dialog.getByLabel('Gruppe').selectOption('Smarthome');
    await dialog.getByText('Name, Icon und Link anpassen').click();
    await dialog.getByLabel('Name').fill('Laserdrucker');
    await dialog.getByLabel('Adresse', { exact: true }).fill('http://100.64.0.1');
    await dialog.getByRole('button', { name: 'Anpassungen speichern' }).click();
    await page.getByRole('dialog', { name: 'Laserdrucker' }).getByText(/Antwortet in \d+ ms/).waitFor();
    await shot(page, 'link', false);
    await dialog.getByRole('button', { name: 'Schließen' }).click();
    await page.locator('section', { has: page.getByRole('heading', { name: 'Smarthome' }) }).locator('.tile', { hasText: 'Laserdrucker' }).waitFor();
    await tile(page, 'Laserdrucker').getByRole('button', { name: /Details und/ }).click();
    await dialog.getByRole('button', { name: 'Link löschen …' }).click();
    await dialog.getByRole('button', { name: 'Endgültig löschen' }).click();
    await tile(page, 'Laserdrucker').waitFor({ state: 'detached' });
  },

  async 'Erreichbarkeit, Speicher, Wartung, Verlauf'(page, { url }) {
    await setup(page, url);
    await page.waitForTimeout(1_500); // jede Adresse muss einmal geantwortet haben
    await go(page, 'Verlauf');
    await page.getByText('Noch keine Ausfälle.').waitFor();
    await go(page, 'Start');
    await demo(page, 'Weboberfläche von immich');
    await tile(page, 'immich server').or(tile(page, 'immich')).first().getByText('Antwortet nicht').waitFor();
    await demo(page, 'Speicher nas-backup');
    await page.locator('.problem-card.disk').getByText(/zu 95 % belegt/).waitFor();
    await demo(page, 'Router (eigener Link)');
    await tile(page, 'Router').getByText('Antwortet nicht').waitFor();
    await page.getByRole('heading', { name: '3 Probleme' }).waitFor();
    await shot(page, 'probleme');
    await go(page, 'Verlauf');
    await page.waitForFunction(() => document.querySelectorAll('.history li').length === 3, null, { timeout: 15_000 });
    await page.getByRole('heading', { name: 'Dauert an' }).waitFor();
    await page.getByText('Weboberfläche antwortet nicht').first().waitFor();
    await demo(page, 'Router (eigener Link)');
    await page.getByRole('heading', { name: 'Heute' }).waitFor();
    await shot(page, 'verlauf');

    await go(page, 'Infrastruktur');
    await page.getByRole('button', { name: 'Wartung' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Gilt für').selectOption('docker-apps');
    await dialog.getByLabel('Dauer').selectOption('2 Stunden');
    await shot(page, 'wartung', false);
    await dialog.getByRole('button', { name: 'Wartung beginnen' }).click();
    await page.getByText('Wartung: docker-apps').waitFor();
    await demo(page, 'Container grafana stürzt ab');
    await page.waitForTimeout(6_500);
    await go(page, 'Verlauf');
    await page.locator('.history li', { hasText: 'grafana' }).getByText('keine Meldung (Wartung)').waitFor();
    const titles = async () => {
      await page.getByRole('button', { name: 'Demo' }).click();
      await page.getByText('Empfangene ntfy').waitFor();
      const list = await page.locator('.messages li strong').allInnerTexts();
      await page.getByRole('dialog').getByRole('button', { name: 'Schließen' }).click();
      return list;
    };
    assert.ok(!(await titles()).includes('grafana ausgefallen'));
    await page.locator('.banner.maintenance').getByRole('button', { name: 'Beenden' }).click();
    await page.locator('.banner.maintenance').waitFor({ state: 'detached' });
    await page.waitForTimeout(1_500);
    const list = await titles();
    for (const expected of ['grafana ausgefallen', 'nas-backup: Speicher zu 95 % voll', 'Router läuft wieder']) assert.ok(list.includes(expected), `${expected} fehlt in ${list.join(', ')}`);
  },

  async 'Ruhezeit und Totmannschalter'(page, { url, log }) {
    await setup(page, url);
    await go(page, 'Einstellungen');
    const panel = (title: string) => page.locator('.panel', { has: page.getByRole('heading', { name: title }) });
    const quiet = panel('Speicher und Ruhezeit');
    await quiet.getByText('Ruhezeit', { exact: true }).click();
    const at = (hours: number) => { const d = new Date(Date.now() + hours * 3600_000); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
    await quiet.getByLabel('Von').fill(at(-1));
    await quiet.getByLabel('Bis').fill(at(1));
    await quiet.getByLabel('Warnen ab').fill('80');
    await quiet.getByRole('button', { name: 'Speichern' }).click();
    await page.getByText('Einstellungen gespeichert').waitFor();

    const watchdog = panel('Totmannschalter');
    await watchdog.getByText('Gespeichert für 100.64.0.98').waitFor();
    await watchdog.getByLabel('Ping-Adresse').fill('http://100.64.0.55/falsch');
    await watchdog.getByRole('button', { name: 'Jetzt testen' }).click();
    await watchdog.getByText('Verbindung abgelehnt').waitFor();
    await watchdog.getByLabel('Ping-Adresse').fill('http://100.64.0.98/ping/geheimnis-123');
    await watchdog.getByRole('button', { name: 'Jetzt testen' }).click();
    await page.getByText('Lebenszeichen angekommen').waitFor();
    await watchdog.getByRole('button', { name: 'Speichern' }).click();
    await page.getByText('Totmannschalter gespeichert').waitFor();
    await shot(page, 'einstellungen-neu');
    assert.ok(!log().includes('geheimnis-123'));

    await go(page, 'Start');
    await page.locator('.problem-card.disk', { hasText: 'nas-backup' }).waitFor(); // 81 % über der neuen Schwelle
    await tile(page, 'grafana').getByRole('button', { name: /Details und/ }).click();
    await page.getByRole('dialog').getByText('Wichtig', { exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Schließen' }).click();
    await demo(page, 'Container grafana stürzt ab');
    await demo(page, 'Healthcheck von paperless');
    await page.waitForTimeout(6_500);
    await page.getByRole('button', { name: 'Demo' }).click();
    await page.locator('.messages').getByText('grafana ausgefallen').waitFor();
    await page.getByText(/Letztes Lebenszeichen an den simulierten Totmannschalter: \d\d:/).waitFor();
    assert.deepEqual(await page.locator('.messages li strong').allInnerTexts(), ['grafana ausgefallen']);
    await page.getByRole('button', { name: 'Schließen' }).click();
    await go(page, 'Einstellungen');
    await quiet.getByText('Ruhezeit', { exact: true }).click();
    await quiet.getByRole('button', { name: 'Speichern' }).click();
    await page.waitForTimeout(500);
    await page.getByRole('button', { name: 'Demo' }).click();
    await page.locator('.messages').getByText('Ruhezeit: 2 Ausfälle, 2 davon dauern an').waitFor();
  },

  async 'Passkey'(page, { url }) {
    await setup(page, url);
    await go(page, 'Einstellungen');
    await page.getByText('nur über eine HTTPS-Adresse').waitFor(); // über die IP nicht möglich
    const local = url.replace('127.0.0.1', 'localhost');
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
    await page.goto(local);
    await page.getByLabel('Passwort').fill(PASSWORD);
    assert.equal(await page.getByRole('button', { name: 'Mit Passkey anmelden' }).count(), 0);
    await page.getByRole('button', { name: 'Anmelden' }).click();
    await go(page, 'Einstellungen');
    const panel = page.locator('.panel', { has: page.getByRole('heading', { name: 'Passkeys' }) });
    await panel.getByLabel('Name des Geräts').fill('Testhandy');
    await panel.getByLabel('Passwort zur Bestätigung').fill('falsch');
    await panel.getByRole('button', { name: 'Passkey hinzufügen' }).click();
    await panel.getByText('Passwort ist falsch').waitFor();
    await panel.getByLabel('Passwort zur Bestätigung').fill(PASSWORD);
    await panel.getByRole('button', { name: 'Passkey hinzufügen' }).click();
    await panel.getByText('Testhandy').waitFor();
    await shot(page, 'passkeys');
    const logout = page.getByRole('button', { name: 'Abmelden' });
    await logout.click();
    const button = page.getByRole('button', { name: 'Mit Passkey anmelden' });
    await button.waitFor();
    await shot(page, 'anmeldung-passkey', false);
    await cdp.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified: false });
    await button.click();
    await page.getByText('Abgebrochen oder Zeit abgelaufen').waitFor();
    await cdp.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified: true });
    await button.click();
    await page.getByRole('navigation').waitFor();
    await go(page, 'Einstellungen');
    await panel.getByText('zuletzt benutzt').waitFor();
    await panel.getByRole('button', { name: 'Passkey Testhandy entfernen' }).click();
    await panel.getByText('Testhandy').waitFor({ state: 'detached' });
    await logout.click();
    await page.getByRole('button', { name: 'Anmelden' }).waitFor();
    assert.equal(await button.count(), 0);
  },
} satisfies Record<string, Part>);

async function runPart(browser: Browser, name: string, part: Part): Promise<string | null> {
  const started = Date.now();
  const server = await startServer();
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 }, locale: 'de-DE', deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|ERR_|EventSource/.test(m.text())) errors.push(m.text()); });
  try {
    await part(page, server);
    assert.deepEqual(errors, [], 'Fehler in der Browser-Konsole');
    console.log(`✔ ${name} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
    return null;
  } catch (err) {
    await shot(page, `FEHLER-${name.replace(/\W+/g, '-')}`, false).catch(() => {});
    console.log(`✖ ${name}\n${(err as Error).stack}`);
    return name;
  } finally {
    await context.close();
    await stopServer(server);
    rmSync(server.dir, { recursive: true, force: true });
  }
}

const browser = await chromium.launch();
const failed = (await Promise.all(Object.entries(parts).filter(([name]) => name.includes(only)).map(([name, part]) => runPart(browser, name, part)))).filter(Boolean);
await browser.close();
console.log(failed.length ? `${failed.length} Teil(e) fehlgeschlagen` : 'Alle Browser-Tests bestanden');
process.exit(failed.length ? 1 : 0);
