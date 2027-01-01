# Homelab-Zentrale

Ein Dashboard nur für dich: Es findet alle LXCs, VMs und Container auf deinen Proxmox- und Docker-Hosts von selbst, zeigt ihren Status live und meldet Ausfälle über ntfy. Dazu kommen eigene Links, Gruppen, ein Verlauf der Ausfälle und ein Wartungsmodus.

**Inhalt:** [Ausprobieren](#0-ausprobieren-ohne-homelab) · [Voraussetzungen](#voraussetzungen) · [Proxmox-Token](#1-proxmox-token-anlegen) · [Socket-Proxy](#2-socket-proxy-aufsetzen) · [Dashboard starten](#3-dashboard-starten) · [Hosts eintragen](#4-hosts-eintragen) · [ntfy](#5-ntfy-einrichten) · [Totmannschalter](#6-totmannschalter) · [HTTPS und Passkeys](#7-https-und-passkeys) · [Update](#8-update) · [Backup](#9-backup-und-wiederherstellung) · [Fehlersuche](#fehlersuche) · [So verhält es sich](#so-verhält-es-sich) · [Entwicklung](#entwicklung)

## 0. Ausprobieren ohne Homelab

Der Demo-Modus simuliert einen Proxmox-Cluster, einen einzelnen Proxmox-Host und vier Docker-Hosts:

```bash
docker run --rm --name homelab-demo -e DEMO=1 -p 127.0.0.1:8080:8080 ghcr.io/crocofied/homelabdashboard
```

Öffne <http://localhost:8080> und lege ein Passwort fest. Ist Port 8080 belegt, nimm `-p 127.0.0.1:8090:8080` und öffne Port 8090. Über **Demo** in der Navigation löst du Ausfälle aus und siehst die Nachrichten, die an ntfy gehen würden. Meldungen kommen in der Demo schon nach 20 Sekunden. Beenden mit `Strg+C`; danach ist alles wieder weg.

## Voraussetzungen

- **Tailscale** läuft auf dem Gerät mit dem Dashboard, auf jedem Proxmox-Node, den du einträgst, und auf **jedem Docker-Host**, auch in den LXCs und VMs mit Docker. `tailscale ip -4` muss dort eine Adresse wie `100.x.y.z` ausgeben. Unprivilegierte LXCs brauchen dafür [Zugriff auf `/dev/net/tun`](https://tailscale.com/docs/features/containers/lxc/lxc-unprivileged).
- **Docker mit Compose v2** auf dem Gerät mit dem Dashboard und auf den Docker-Hosts. Test: `docker compose version`.
- Führe alle Befehle **als root** aus (`sudo -i`).

Die Adressen `100.64.0.…` in dieser Anleitung sind Beispiele.

## 1. Proxmox-Token anlegen

Öffne die **Shell eines Proxmox-Nodes** als root. In einem Cluster reicht ein Node, Benutzer und Token gelten überall.

**Leserechte (nötig).** Nimm den Block für deine Version (`pveversion` zeigt sie an).

Proxmox VE 9:

```bash
pveum role add HomelabLesen --privs "Sys.Audit Datastore.Audit VM.Audit VM.GuestAgent.Audit"
```

Proxmox VE 8:

```bash
pveum role add HomelabLesen --privs "Sys.Audit Datastore.Audit VM.Audit"
```

Danach für beide Versionen:

```bash
pveum user add homelab@pve --comment "Homelab-Zentrale"
pveum acl modify / --users 'homelab@pve' --roles HomelabLesen
pveum user token add homelab@pve dashboard --privsep 1
pveum acl modify / --tokens 'homelab@pve!dashboard' --roles HomelabLesen
```

Der dritte Befehl zeigt das **Secret** (`value`) genau einmal an. Notiere es. Die Token-ID ist `homelab@pve!dashboard`.

> Die Rolle muss wirklich an Benutzer **und** Token hängen. Fehlt eine der beiden Zuweisungen, sieht das Dashboard nichts.

Unter Proxmox VE 8 gibt es kein reines Leserecht für den Guest-Agent. IPs von VMs bleiben dort unbekannt, sofern sie nicht per Cloud-Init fest eingetragen sind. Docker-Hosts in solchen VMs ordnest du in Schritt 4 von Hand zu. LXCs sind nicht betroffen.

**Power-Rechte (optional).** Nur nötig, wenn du LXCs und VMs aus dem Dashboard starten und stoppen willst:

```bash
pveum role add HomelabPower --privs "VM.PowerMgmt"
pveum acl modify / --users 'homelab@pve' --roles HomelabPower
pveum acl modify / --tokens 'homelab@pve!dashboard' --roles HomelabPower
```

> Verwende auch hier den Pfad `/`. Auf `/vms` würde die Power-Rolle die Leserechte für alle Gäste ersetzen statt sie zu ergänzen.

Power-Rechte wieder entziehen:

```bash
pveum acl delete / --users 'homelab@pve' --roles HomelabPower
pveum acl delete / --tokens 'homelab@pve!dashboard' --roles HomelabPower
```

**Fingerprint anzeigen.** Proxmox nutzt ab Werk ein selbstsigniertes Zertifikat. Den Fingerprint brauchst du in Schritt 4 zum Vergleichen, im Cluster einmal pro eingetragenem Node:

```bash
cd /etc/pve/local && openssl x509 -noout -fingerprint -sha256 -in "$([ -f pveproxy-ssl.pem ] && echo pveproxy-ssl.pem || echo pve-ssl.pem)"
```

## 2. Socket-Proxy aufsetzen

Auf **jedem Docker-Host**, auch in LXCs und VMs. Der Docker-Socket selbst bleibt dabei im Gerät: Ins Tailscale-Netz kommt nur der Proxy, und der lässt ausschließlich die nötigen Anfragen durch.

| Variante | Erlaubt |
| --- | --- |
| `socket-proxy/nur-lesen` | Containerliste, CPU und RAM der Container, Docker-Version |
| `socket-proxy/mit-aktionen` | zusätzlich Start, Stop, Neustart |

In beiden Varianten gesperrt: Löschen, Anlegen, Shell, Logs, Dateien und Umgebungsvariablen der Container.

**Auf dem Docker-Host** ausführen. Trage in der ersten Zeile die Tailscale-IP des Geräts ein, auf dem das Dashboard laufen wird, und in der zweiten die Variante:

```bash
DASHBOARD_IP=100.64.0.10
VARIANTE=nur-lesen
mkdir -p /opt/socket-proxy && cd /opt/socket-proxy
curl -fsSLo compose.yaml "https://raw.githubusercontent.com/crocofied/homelabdashboard/main/socket-proxy/$VARIANTE/compose.yaml"
cat > .env <<EOF
TAILSCALE_IP=$(tailscale ip -4)
DOCKER_GID=$(stat -c %g /var/run/docker.sock)
ALLOWED_CLIENTS=$DASHBOARD_IP/32
EOF
docker compose up -d
docker ps --filter name=socket-proxy
```

In der letzten Ausgabe muss nach etwa 30 Sekunden `healthy` stehen.

**Läuft das Dashboard auf demselben Gerät**, sieht der Proxy statt der Tailscale-IP eine interne Docker-Adresse. Trage dann ein:

```bash
sed -i 's#^ALLOWED_CLIENTS=.*#ALLOWED_CLIENTS=172.16.0.0/12,192.168.0.0/16#' .env && docker compose up -d
```

**Nach einem Neustart des Geräts** kann Docker schneller sein als Tailscale. Dann fehlt die IP noch, und der Container startet nicht. Einmalig auf jedem Gerät mit Socket-Proxy oder Dashboard einrichten:

```bash
echo 'net.ipv4.ip_nonlocal_bind=1' > /etc/sysctl.d/90-tailscale-docker.conf && sysctl --system
```

Später von `nur-lesen` auf `mit-aktionen` wechseln: den ersten Block mit `VARIANTE=mit-aktionen` noch einmal ausführen. Läuft das Dashboard auf demselben Gerät, danach auch den zweiten.

## 3. Dashboard starten

Auf dem Gerät, auf dem das Dashboard laufen soll (amd64 oder arm64, zum Beispiel ein Raspberry Pi mit 64-Bit-System):

```bash
mkdir -p /opt/homelab && cd /opt/homelab
curl -fsSLO https://raw.githubusercontent.com/crocofied/homelabdashboard/main/compose.yaml
[ -f .env ] || cat > .env <<EOF
TAILSCALE_IP=$(tailscale ip -4)
SECRET_KEY=$(openssl rand -hex 32)
PORT=8080
TZ=Europe/Berlin
EOF
chmod 600 .env
docker compose up -d
echo "http://$(tailscale ip -4):8080"
```

Öffne die angezeigte Adresse und lege **sofort** dein Passwort fest. Bis dahin könnte das jedes Gerät in deinem Tailnet tun.

Mit `SECRET_KEY` aus der Datei `/opt/homelab/.env` werden gespeicherte Tokens verschlüsselt. Bewahre ihn zusätzlich in deinem Passwortmanager auf.

## 4. Hosts eintragen

**Einstellungen → Hosts.** Jeden Host trägst du einmal ein, alles darauf erscheint von selbst.

**Proxmox-Host**

1. Adresse: Tailscale-IP des Nodes. Dazu Token-ID und Secret aus Schritt 1.
2. **Verbindung testen.** Bei einem selbstsignierten Zertifikat zeigt das Dashboard dessen Fingerprint. Stimmt er mit dem aus Schritt 1 überein, klicke **Stimmt überein, übernehmen**. Vorher wird der Token nicht gesendet.
3. **Speichern.**

In einem Cluster trägst du nur **einen** Host ein. Über **Weitere Cluster-Adresse** ergänzt du andere Nodes, damit die Anzeige weiterläuft, wenn der erste ausfällt. Jeder Node hat einen eigenen Fingerprint.

**Docker-Host**

1. Adresse: Tailscale-IP des Docker-Hosts.
2. **Verbindung testen**, dann **Speichern.**

Das Dashboard ordnet den Docker-Host per IP dem passenden LXC, der VM oder dem Node zu. Passt das nicht, wähle unter **Läuft auf** das richtige Ziel oder **Eigenständig**.

**Aktionen** sind zunächst aus. Du schaltest sie pro Host frei. Dafür braucht Proxmox die Power-Rechte und Docker die Variante `mit-aktionen`.

## 5. ntfy einrichten

1. Installiere die ntfy-App auf dem Handy.
2. Im Dashboard unter **Einstellungen → Benachrichtigungen**: Server eintragen (`https://ntfy.sh` oder deinen eigenen), bei **Topic** auf **Zufällig** klicken.
3. Abonniere in der App genau dieses Topic, bei eigenem Server auch dessen Adresse.
4. **Testnachricht senden.** Kommt sie an, **Benachrichtigungen senden** einschalten und **Speichern.**

Auf ntfy.sh kann jeder mitlesen, der den Topic-Namen kennt. Deshalb das zufällige Topic. Für geschützte Topics trägst du ein Zugriffstoken ein.

Läuft ntfy in deinem eigenen Homelab, kann es bei einem Ausfall selbst betroffen sein. Meldungen werden dann bis zu 24 Stunden lang nachgeholt.

## 6. Totmannschalter

Fällt das Gerät mit dem Dashboard aus, kann es dir nichts mehr melden. Dafür brauchst du einen Dienst **außerhalb** deines Homelabs, der Alarm schlägt, sobald das Lebenszeichen ausbleibt. Mit healthchecks.io:

1. Dort einen Check anlegen: Period **1 Minute**, Grace Time **5 Minuten**. Unter Integrations einstellen, wie du benachrichtigt wirst.
2. Die Ping-URL kopieren (`https://hc-ping.com/…`).
3. Im Dashboard unter **Einstellungen → Totmannschalter** einfügen, **Jetzt testen**, einschalten, **Speichern.**

Jeder andere Dienst mit einer Ping-Adresse geht auch, zum Beispiel ein Push-Monitor in einem Uptime Kuma, das woanders läuft. Der Dienst erfährt nur, dass das Dashboard lebt, und die IP-Adresse deines Anschlusses.

## 7. HTTPS und Passkeys

Der Verkehr im Tailnet ist auch ohne HTTPS verschlüsselt. Für die Anmeldung mit Fingerabdruck oder Gesicht verlangen Browser aber eine HTTPS-Adresse.

1. In der Tailscale-Verwaltung unter **DNS** einschalten: **MagicDNS** und **HTTPS Certificates**. Der Gerätename steht danach in öffentlichen Zertifikatslisten; erreichbar wird das Gerät dadurch nicht.
2. Auf dem Gerät mit dem Dashboard:

   ```bash
   cd /opt/homelab
   curl -fsSLO https://raw.githubusercontent.com/crocofied/homelabdashboard/main/compose.https.yaml
   echo 'COMPOSE_FILE=compose.yaml:compose.https.yaml' >> .env
   docker compose up -d
   tailscale serve --bg 8080
   ```

   Die Zusatzdatei öffnet das Dashboard auch auf `127.0.0.1`, also nur für dieses Gerät. Dorthin leitet Tailscale weiter. Bei einem anderen `PORT` die Zahl im letzten Befehl anpassen.
3. Öffne die angezeigte Adresse (`https://gerät.tailnet.ts.net`) und melde dich mit dem Passwort an.
4. **Einstellungen → Passkeys → Passkey hinzufügen.** Auf jedem Gerät wiederholen, sofern es Passkeys nicht ohnehin abgleicht.

Ein Passkey gilt nur für die Adresse, unter der du ihn angelegt hast. Das Passwort funktioniert weiterhin.

## 8. Update

Vorher ein [Backup](#9-backup-und-wiederherstellung) machen. Dann das Dashboard:

```bash
cd /opt/homelab && docker compose pull && docker compose up -d
```

Die Datenbank wird beim ersten Start angepasst. Zurück zur alten Version geht es danach nur mit dem Backup.

Socket-Proxy auf jedem Docker-Host:

```bash
cd /opt/socket-proxy && docker compose pull && docker compose up -d
```

## 9. Backup und Wiederherstellung

Alle Einstellungen liegen in einer SQLite-Datei. Die Sicherung läuft im Betrieb:

```bash
cd /opt/homelab
docker compose exec -T dashboard node src/server/cli.ts backup > "homelab-$(date +%F).db"
```

Sichere dazu die Datei **`.env`**, aber an einem anderen Ort: Wer beides hat, kann die Tokens entschlüsseln. Ohne `SECRET_KEY` bleiben Namen, Icons, Gruppen und Links erhalten. Tokens und die Adresse des Totmannschalters musst du neu eintragen.

Wiederherstellen (Dateiname anpassen):

```bash
cd /opt/homelab
docker compose stop
docker compose run --rm -T dashboard node src/server/cli.ts restore < homelab-2027-01-01.db
docker compose up -d
```

**Passwort vergessen?** Der Befehl entfernt Passwort und Passkeys. Lege danach sofort im Browser ein neues Passwort fest:

```bash
cd /opt/homelab
docker compose exec dashboard node src/server/cli.ts reset-password
```

## Fehlersuche

| Meldung | Lösung |
| --- | --- |
| Socket-Proxy verweigert den Zugriff | `docker logs socket-proxy` zeigt unter `client=` die Adresse, die ankommt. Diese in `ALLOWED_CLIENTS` eintragen. |
| `TAILSCALE_IP` fehlt (beim Start) | `tailscale ip -4` gibt auf diesem Gerät nichts aus. Tailscale installieren und mit `tailscale up` anmelden, dann die Adresse in `.env` eintragen. |
| Secret, Token oder Ping-Adresse „nicht lesbar“ | In `.env` steht ein anderer `SECRET_KEY` als beim Speichern. Den alten wieder eintragen oder die Werte neu eingeben. |
| Verbindung abgelehnt | Läuft der Proxy? `docker ps` auf dem Docker-Host. Nach einem Neustart siehe `ip_nonlocal_bind` in Schritt 2. |
| Zeitüberschreitung | Gerät aus, Tailscale getrennt oder durch Tailscale-ACLs gesperrt. Test vom Dashboard-Gerät: `tailscale ping 100.64.0.21` |
| Token wird abgelehnt | Secret oder Token-ID falsch oder Token abgelaufen. Prüfen mit `pveum user token list homelab@pve`. |
| Token sieht keine Nodes | Rolle fehlt beim Benutzer oder beim Token, siehe Schritt 1. |
| Zertifikat passt nicht zum Fingerprint | Das Zertifikat wurde erneuert. **Bearbeiten → Verbindung testen**, neuen Fingerprint vergleichen und übernehmen. |
| Dienst läuft, zeigt aber „Antwortet nicht“ | Das Dashboard erreicht den Link des Dienstes nicht. Stimmt der Link? Sonst in den Details **Erreichbarkeit prüfen** ausschalten. |
| CPU und RAM der Container fehlen | Die `compose.yaml` des Socket-Proxys ist veraltet. Den Block aus Schritt 2 noch einmal ausführen. |
| Proxmox-Speicher fehlen | Dem Token fehlt ein Leserecht: `pveum role modify HomelabLesen --privs "Datastore.Audit" --append 1` |
| `denied` oder `unauthorized` beim Laden des Images | Das Paket auf GitHub ist noch nicht öffentlich, siehe [Entwicklung](#entwicklung). |
| Kein Knopf für Passkeys | Das Dashboard ist über die IP statt über die HTTPS-Adresse geöffnet, siehe Schritt 7. |
| VM ohne IP | In der VM `qemu-guest-agent` installieren und in Proxmox unter Optionen einschalten. |
| Dashboard startet nicht | `cd /opt/homelab && docker compose logs` nennt den Grund. |

## So verhält es sich

**Status**

- **Nicht erreichbar** heißt: Der Host antwortet nicht. Du siehst die letzten bekannten Daten mit Zeitpunkt. Der Container kann trotzdem laufen.
- **Gestoppt** heißt: Der Host antwortet und meldet den Dienst als gestoppt.
- **Fehlerhaft** heißt: Der Healthcheck des Containers schlägt fehl.
- **Antwortet nicht** heißt: Der Container läuft, aber unter seinem Link meldet sich nichts mehr oder nur ein Serverfehler (HTTP 500 und höher).
- Abgefragt wird alle 10 Sekunden, Links jede Minute. Proxmox aktualisiert seine eigenen Werte nur etwa im gleichen Takt.

**Alarme**

- Gemeldet wird, was vorher lief und dann länger als 2 Minuten ausfällt. Entwarnung kommt nach 30 Sekunden stabilem Lauf.
- Fällt ein Host, Node, LXC oder eine VM aus, kommt dafür **eine** Meldung. Alles darunter wird nur mitgezählt.
- Gelöschte Container gelten nicht als Ausfall.
- Ist ein LXC stumm, gilt das auch für alles darin, solange der LXC selbst die Ursache ist.
- Was du über das Dashboard stoppst, bleibt still, bis es wieder läuft.
- **Erreichbarkeit:** Ein Link löst erst Alarm aus, wenn er schon einmal geantwortet hat. Anmeldeseiten und „nicht gefunden“ zählen als Antwort. Nach einem Start hat der Dienst eine Minute Zeit, solange steht dort **Startet**. Das Zertifikat wird dabei nicht geprüft; gesendet werden keine Zugangsdaten.
- **Speicher:** Gewarnt wird ab 90 % bei Nodes, LXCs und Proxmox-Speichern, entwarnt erst 3 Prozentpunkte unter der Schwelle. Bei VMs kennt Proxmox die Belegung nicht.
- **Wartung:** Pausiert die Meldungen für alles oder für einen Host samt allem darauf und endet von selbst. Was dann noch ausgefallen ist, wird gemeldet.
- **Ruhezeit:** Hosts, Nodes und als **Wichtig** markierte Dienste melden sich sofort. Alles andere kommt danach in einer Sammelmeldung, auch wenn es inzwischen wieder läuft.
- **Verlauf:** Hält Ausfälle 30 Tage lang fest, auch stumme und solche während der Wartung.

**Dienste**

- Datenbanken und andere Hilfscontainer sind auf der Startseite zunächst ausgeblendet, werden aber überwacht.
- Name, Icon, Link und Sichtbarkeit hängen am Compose-Dienst oder Containernamen, nicht an der Container-ID.
- Auf der Startseite öffnet das Logo den Dienst, der Name darunter zeigt die Details. Zu den Favoriten kommt ein Dienst über den Stern am Logo oder über die Details.
- Der Ring um ein Logo zeigt die CPU-Last, bei kleinen Werten vergrößert: 1 % füllt ein Zehntel, 25 % die Hälfte. Den genauen Wert nennen die Details.
- **Anordnen** unten auf der Startseite sortiert Dienste und legt Gruppen an: mit der Maus, auf dem Handy am Griff oder mit den Pfeiltasten. Neue Dienste erscheinen unter **Weitere Dienste**.
- **Eigener Link** nimmt Geräte außerhalb von Docker und Proxmox auf die Startseite.
- CPU der Container ist der Anteil am ganzen Host. Gelesen wird sie nur, solange das Dashboard irgendwo geöffnet ist.

**Aktionen**

- **Stoppen** fährt LXCs und VMs geordnet herunter und schaltet sie nach 2 Minuten ohne Reaktion hart aus.
- Das Dashboard selbst und die Socket-Proxys lassen sich nicht stoppen. Sonst wäre der Rückweg weg.

**Feineinstellung.** Diese Werte kannst du in der `compose.yaml` unter `environment` ergänzen: `POLL_SECONDS` (10), `TIMEOUT_SECONDS` (8), `ALERT_DELAY_SECONDS` (120), `RECOVER_SECONDS` (30), `PROBE_SECONDS` (60, Prüfung der Links), `PING_SECONDS` (60, Totmannschalter).

## Entwicklung

Node.js ab Version 24.

```bash
npm ci
npm run demo        # bauen und im Demo-Modus starten: http://localhost:8080
npm test            # Server-Tests mit simulierten Hosts
npx playwright install --with-deps chromium && npm run build && npm run e2e   # Browser-Tests
```

Demo aus dem eigenen Stand: `docker compose -f compose.demo.yaml up --build`. Eigenes Image statt des fertigen: `docker build -t ghcr.io/crocofied/homelabdashboard .`

**Veröffentlichen.** Jeder Push auf `main` startet die Tests und legt danach das Image `ghcr.io/crocofied/homelabdashboard:latest` für amd64 und arm64 ab. Ein Tag wie `v1.2.0` erzeugt zusätzlich `:1.2.0` und `:1.2`.

Beim **allerersten Mal** kann das Paket noch privat sein, auch in einem öffentlichen Repository. Einmalig umstellen: GitHub-Profil → **Packages** → **homelabdashboard** → **Package settings** → **Change visibility** → **Public**.

| Ordner | Inhalt |
| --- | --- |
| `src/server/sources` | Eine Datei pro Quelle. Eine neue Quelle braucht nur die Schnittstelle `Source` und einen Eintrag in `index.ts`. |
| `src/server/hub.ts` | Abfrageschleifen, Gesamtstand, Aktionen |
| `src/server/alerts.ts` | Alarmregeln als reine Funktion |
| `src/server/db.ts` | Datenbank samt Migrationen |
| `src/server/demo` | Simuliertes Homelab |
| `src/web` | Oberfläche (Preact) |
