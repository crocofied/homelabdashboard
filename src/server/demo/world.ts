import http from 'node:http';
import https from 'node:https';
import type { AddressInfo, Socket } from 'node:net';
import type { Dialer } from '../http.ts';
import { DEMO_CERT, DEMO_KEY } from './cert.ts';

/**
 * Simuliertes Homelab: echte HTTP(S)-Server auf lokalen Ports, die sich wie Proxmox, docker-socket-proxy
 * und ntfy verhalten. Das Dashboard spricht sie mit demselben Code an wie echte Hosts.
 */

export const DEMO_TOKEN_ID = 'homelab@pve!dashboard';
export const DEMO_SECRET = 'demo0000-1111-2222-3333-444455556666';

const GB = 1024 ** 3;
type Availability = 'ok' | 'hang' | 'refuse';

export interface SimNode { name: string; cluster: string | null; ip: string; online: boolean; cpus: number; memGb: number; diskGb: number; load: number }
export interface SimGuest {
  vmid: number; type: 'lxc' | 'qemu'; name: string; node: string; status: 'running' | 'stopped'; previous: 'running' | 'stopped'; changedAt: number;
  ips: string[]; agent: boolean; cpus: number; memGb: number; diskGb: number; load: number; template?: boolean; lock?: string; startedAt: number;
}
export interface SimContainer {
  id: string; name: string; image: string; state: string; health: 'healthy' | 'unhealthy' | 'starting' | null; exitCode: number;
  ports: [publicPort: number, privatePort: number, ip?: string, proto?: string][]; project: string | null; service: string | null; oneoff?: boolean;
  created: number; since: number;
  /** Antwortet die Weboberfläche? Der Container läuft davon unabhängig. */
  web: boolean;
  cpu: number; memMb: number; cpuUsed: number;
}
export interface SimDocker {
  label: string; address: string; vmid: number | null; canAct: boolean; mode: Availability; containers: SimContainer[];
}
interface Task { done: boolean; exit: string }

let idCounter = 1;
export const newId = (): string => (idCounter++).toString(16).padStart(4, '0').repeat(3) + 'd'.repeat(52);

export function container(
  name: string, image: string, ports: SimContainer['ports'], project: string | null, extra: Partial<SimContainer> = {},
): SimContainer {
  const now = Date.now();
  return {
    id: newId(), name: project ? `${project}-${name}-1` : name, image, state: 'running', health: null, exitCode: 0, ports, project,
    service: project ? name : null, created: now, since: now - 3 * 3600_000, web: true,
    cpu: 0.002 + (name.length % 7) * 0.006, memMb: 40 + (name.length * 37) % 600, cpuUsed: 0, ...extra,
  };
}

const ago = (since: number): string => {
  const s = Math.max(1, Math.round((Date.now() - since) / 1000));
  return s < 60 ? `${s} seconds` : s < 3600 ? `${Math.round(s / 60)} minutes` : `${Math.round(s / 3600)} hours`;
};
const wobble = (base: number): number => Math.min(0.98, Math.max(0.005, base * (0.8 + Math.random() * 0.4)));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class DemoWorld {
  nodes: SimNode[] = [
    { name: 'pve1', cluster: 'heimnetz', ip: '100.64.0.11', online: true, cpus: 12, memGb: 64, diskGb: 480, load: 0.21 },
    { name: 'pve2', cluster: 'heimnetz', ip: '100.64.0.12', online: true, cpus: 8, memGb: 32, diskGb: 240, load: 0.12 },
    { name: 'mini', cluster: null, ip: '100.64.0.13', online: true, cpus: 4, memGb: 16, diskGb: 120, load: 0.07 },
  ];
  guests: SimGuest[] = [
    this.#guest(101, 'lxc', 'docker-media', 'pve1', ['192.168.1.21', '100.64.0.21'], 4, 8, 64, 0.34),
    this.#guest(102, 'lxc', 'pihole', 'pve1', ['192.168.1.5', '100.64.0.5'], 1, 0.5, 8, 0.02),
    this.#guest(110, 'qemu', 'homeassistant', 'pve1', ['192.168.1.10', '100.64.0.10'], 2, 4, 32, 0.08),
    this.#guest(111, 'qemu', 'docker-apps', 'pve2', ['192.168.1.22', '100.64.0.22'], 4, 12, 100, 0.18),
    this.#guest(120, 'lxc', 'nextcloud', 'pve2', ['192.168.1.20', '100.64.0.20'], 2, 4, 200, 0.05),
    { ...this.#guest(130, 'qemu', 'windows-test', 'pve2', [], 4, 8, 80, 0), status: 'stopped', previous: 'stopped', agent: false },
    { ...this.#guest(9000, 'qemu', 'debian-vorlage', 'pve1', [], 2, 2, 10, 0), status: 'stopped', previous: 'stopped', template: true },
    this.#guest(200, 'lxc', 'backup', 'mini', ['192.168.1.40', '100.64.0.40'], 2, 2, 50, 0.03),
  ];
  dockers: SimDocker[] = [
    {
      label: 'docker-media', address: '100.64.0.21:2375', vmid: 101, canAct: true, mode: 'ok', containers: [
        container('jellyfin', 'lscr.io/linuxserver/jellyfin:latest', [[8096, 8096]], 'media', { health: 'healthy' }),
        container('sonarr', 'lscr.io/linuxserver/sonarr:latest', [[8989, 8989]], 'media'),
        container('radarr', 'lscr.io/linuxserver/radarr:latest', [[7878, 7878]], 'media'),
        container('prowlarr', 'lscr.io/linuxserver/prowlarr:latest', [[9696, 9696]], 'media'),
        container('qbittorrent', 'lscr.io/linuxserver/qbittorrent:latest', [[6881, 6881, '0.0.0.0', 'udp'], [8080, 8080]], 'media'),
        container('socket-proxy', 'wollomatic/socket-proxy:1', [[2375, 2375, '100.64.0.21']], 'socket-proxy'),
      ],
    },
    {
      label: 'docker-apps', address: '100.64.0.22:2375', vmid: 111, canAct: true, mode: 'ok', containers: [
        container('server', 'ghcr.io/immich-app/immich-server:release', [[2283, 2283]], 'immich', { health: 'healthy' }),
        container('database', 'ghcr.io/immich-app/postgres:16', [], 'immich', { health: 'healthy' }),
        container('redis', 'docker.io/valkey/valkey:9', [], 'immich', { health: 'healthy' }),
        container('vaultwarden', 'vaultwarden/server:latest', [[8443, 80]], 'vaultwarden', { health: 'healthy' }),
        container('paperless', 'ghcr.io/paperless-ngx/paperless-ngx:latest', [[8000, 8000]], 'paperless', { health: 'healthy' }),
        container('grafana', 'grafana/grafana-oss:latest', [[3000, 3000]], 'monitoring'),
        container('prometheus', 'prom/prometheus:latest', [[9090, 9090, '127.0.0.1']], 'monitoring'),
        container('nginx-proxy-manager', 'jc21/nginx-proxy-manager:latest', [[80, 80], [81, 81], [443, 443]], 'proxy'),
        container('alte-testdatenbank', 'mariadb:11', [], null, { state: 'exited', since: Date.now() - 90 * 3600_000 }),
      ],
    },
    {
      label: 'raspberrypi', address: '100.64.0.31:2375', vmid: null, canAct: false, mode: 'ok', containers: [
        container('zigbee2mqtt', 'ghcr.io/koenkk/zigbee2mqtt:latest', [[8080, 8080]], 'smarthome'),
        container('mosquitto', 'eclipse-mosquitto:2', [[1883, 1883]], 'smarthome'),
        container('uptime-kuma', 'louislam/uptime-kuma:2', [[3001, 3001]], null, { health: 'healthy' }),
      ],
    },
    {
      label: 'nas', address: '100.64.0.32:2375', vmid: null, canAct: true, mode: 'ok', containers: [
        container('gitea', 'gitea/gitea:latest', [[3000, 3000], [2222, 22]], 'gitea'),
        container('syncthing', 'syncthing/syncthing:latest', [[8384, 8384]], null, { health: 'healthy' }),
      ],
    },
  ];

  tokenValid = true;
  tokenRights: 'full' | 'readonly' | 'none' = 'full';
  ntfyMode: Availability = 'ok';
  watchdogMode: Availability = 'ok';
  pings: number[] = [];
  routerUp = true;
  /** Gibt der Socket-Proxy die Auslastung frei? */
  statsAllowed = true;
  storages = [
    { name: 'local', node: 'pve1', shared: false, type: 'dir', totalGb: 94, usedGb: 31 },
    { name: 'local-zfs', node: 'pve1', shared: false, type: 'zfspool', totalGb: 860, usedGb: 402 },
    { name: 'local', node: 'pve2', shared: false, type: 'dir', totalGb: 94, usedGb: 22 },
    { name: 'local-lvm', node: 'pve2', shared: false, type: 'lvmthin', totalGb: 348, usedGb: 190 },
    { name: 'nas-backup', node: '*', shared: true, type: 'nfs', totalGb: 3600, usedGb: 2900 },
    { name: 'local', node: 'mini', shared: false, type: 'dir', totalGb: 110, usedGb: 46 },
  ];
  messages: { at: number; topic: string; title: string; message: string; priority: number; tags: string[] }[] = [];
  /** So lange zeigt /cluster/resources nach einer Änderung noch den alten Zustand – wie echtes Proxmox. */
  lagMs = 4_000;
  /** Verzögerte Antwort von ntfy, nur für Tests */
  ntfyDelayMs = 0;
  actionMs = 800;
  /** Zugriffe auf Proxmox-Live-Endpunkte, nur für Tests */
  requests: string[] = [];

  #tasks = new Map<string, Task>();
  #servers: http.Server[] = [];
  #routes = new Map<string, number>();
  #pveMode = new Map<string, Availability>();

  #guest(vmid: number, type: 'lxc' | 'qemu', name: string, node: string, ips: string[], cpus: number, memGb: number, diskGb: number, load: number): SimGuest {
    return {
      vmid, type, name, node, status: 'running', previous: 'running', changedAt: 0, ips, agent: true, cpus, memGb, diskGb, load,
      startedAt: Date.now() - vmid * 3600_000,
    };
  }

  // ---------- Start/Stop ----------

  async start(): Promise<void> {
    for (const node of this.nodes) {
      await this.#listen(`${node.ip}:8006`, true, () => (node.online ? this.#pveMode.get(node.name) ?? 'ok' : 'hang'), (req, res, body) => this.#proxmox(node, req, res, body));
    }
    for (const d of this.dockers) {
      await this.#listen(d.address, false, () => (this.#guestUp(d.vmid) ? d.mode : 'hang'), (req, res) => this.#docker(d, req, res));
    }
    await this.#listen('web', false, () => 'ok', (_, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<h1>Demo</h1>'); });
    await this.#listen('100.64.0.98:80', false, () => this.watchdogMode, (_, res) => { this.pings.push(Date.now()); this.pings.splice(0, this.pings.length - 20); res.end('OK'); });
    await this.#listen('100.64.0.99:80', false, () => this.ntfyMode, (req, res, body) => this.#ntfy(req, res, body));
  }

  async stop(): Promise<void> {
    await Promise.all(this.#servers.map((s) => new Promise<void>((resolve) => { s.close(() => resolve()); s.closeAllConnections(); })));
    this.#servers = [];
  }

  dial: Dialer = (host, port) => {
    const local = this.#routes.get(`${host}:${port}`);
    if (local !== undefined) return { host: '127.0.0.1', port: local };
    if (this.#hasWeb(host, port)) return { host: '127.0.0.1', port: this.#routes.get('web')! };
    // Im simulierten Netz gibt es sonst nichts: sofort "abgelehnt" statt echter Verbindungsversuche.
    return host.startsWith('100.64.0.') ? { host: '127.0.0.1', port: 1 } : null;
  };

  /** Weboberflächen der simulierten Container und des Routers */
  #hasWeb(host: string, port: number): boolean {
    if (host === '100.64.0.1' && port === 80) return this.routerUp;
    const d = this.dockers.find((x) => x.address.startsWith(`${host}:`));
    return d !== undefined && d.mode === 'ok' && this.#guestUp(d.vmid)
      && d.containers.some((c) => c.state === 'running' && c.web && c.ports.some(([p, , ip, proto = 'tcp']) => p === port && proto === 'tcp' && !ip?.startsWith('127.')));
  }

  setProxmoxMode(node: string, mode: Availability): void { this.#pveMode.set(node, mode); }

  async #listen(
    address: string, secure: boolean, mode: () => Availability,
    handle: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => Promise<void> | void,
  ): Promise<void> {
    const listener = (req: http.IncomingMessage, res: http.ServerResponse) => {
      const state = mode();
      if (state === 'refuse') return void req.socket.destroy();
      if (state === 'hang') return; // nimmt an, antwortet aber nie
      let body = '';
      req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
      req.on('end', () => void handle(req, res, body));
    };
    const server = secure ? https.createServer({ cert: DEMO_CERT, key: DEMO_KEY }, listener) : http.createServer(listener);
    server.on('connection', (socket: Socket) => { if (mode() === 'refuse') socket.destroy(); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    this.#servers.push(server);
    this.#routes.set(address, (server.address() as AddressInfo).port);
  }

  #guestUp(vmid: number | null): boolean {
    if (vmid === null) return true;
    const g = this.guests.find((x) => x.vmid === vmid);
    return g?.status === 'running' && this.nodes.some((n) => n.name === g.node && n.online);
  }

  // ---------- Proxmox ----------

  #proxmox(via: SimNode, req: http.IncomingMessage, res: http.ServerResponse, body: string): void {
    const json = (data: unknown) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ data })); };
    const error = (code: number, reason: string) => { res.writeHead(code, reason); res.end(JSON.stringify({ data: null })); };
    const path = (req.url ?? '').split('?')[0]!.replace(/^\/api2\/json/, '');
    this.requests.push(`${req.method} ${path}${body ? ` ${body}` : ''}`);
    if (this.requests.length > 500) this.requests.splice(0, 250);

    if (req.headers.authorization !== `PVEAPIToken=${DEMO_TOKEN_ID}=${DEMO_SECRET}` || !this.tokenValid) return error(401, 'invalid token value!');
    const members = this.nodes.filter((n) => (via.cluster ? n.cluster === via.cluster : n === via));
    const names = new Set(members.map((n) => n.name));
    const guests = this.guests.filter((g) => names.has(g.node));

    if (path === '/version') return json({ version: '9.1.4', release: '9.1' });
    if (path === '/access/permissions') {
      const read = { 'Sys.Audit': 1, 'Datastore.Audit': 1, 'VM.Audit': 1, 'VM.GuestAgent.Audit': 1 };
      return json(this.tokenRights === 'none' ? {} : { '/': this.tokenRights === 'full' ? { ...read, 'VM.PowerMgmt': 1 } : read });
    }
    if (path === '/cluster/resources') {
      if (this.tokenRights === 'none') return json([]);
      return json([...members.map((n) => this.#nodeResource(n)), ...guests.map((g) => this.#guestResource(g)), ...this.#storageResources(members)]);
    }
    if (this.tokenRights === 'none') return error(403, 'Permission check failed (/, Sys.Audit)');
    if (path === '/cluster/status') {
      return json([
        ...(via.cluster ? [{ type: 'cluster', name: via.cluster, nodes: members.length, quorate: 1 }] : []),
        ...members.map((n) => ({ type: 'node', name: n.name, ip: n.ip, online: n.online ? 1 : 0, local: n === via ? 1 : 0 })),
      ]);
    }
    const task = /^\/nodes\/[^/]+\/tasks\/([^/]+)\/status$/.exec(path);
    if (task) {
      const t = this.#tasks.get(decodeURIComponent(task[1]!));
      return t ? json(t.done ? { status: 'stopped', exitstatus: t.exit } : { status: 'running' }) : error(500, 'no such task');
    }
    const match = /^\/nodes\/([^/]+)\/(lxc|qemu)\/(\d+)\/(.+)$/.exec(path);
    const guest = match && guests.find((g) => g.vmid === Number(match[3]) && g.type === match[2] && g.node === match[1]);
    if (!guest) return error(500, 'Configuration file does not exist');
    if (!members.find((n) => n.name === guest.node)!.online) return error(595, 'No route to host');
    const sub = match[4]!;
    if (sub === 'interfaces') return json(this.#interfaces(guest));
    if (sub === 'agent/network-get-interfaces') return guest.agent && guest.status === 'running' ? json({ result: this.#interfaces(guest) }) : error(500, 'QEMU guest agent is not running');
    if (sub === 'config') return json({ hostname: guest.name, net0: 'name=eth0,bridge=vmbr0,ip=dhcp' });
    if (sub === 'status/current') return json({ status: guest.status, uptime: this.#uptime(guest), cpu: 0, mem: 0 });
    const command = /^status\/(start|shutdown|reboot)$/.exec(sub)?.[1];
    if (command && req.method === 'POST') {
      if (this.tokenRights !== 'full') return error(403, `Permission check failed (/vms/${guest.vmid}, VM.PowerMgmt)`);
      const upid = `UPID:${guest.node}:${newId().slice(0, 8)}:vz${command}:${guest.vmid}:${DEMO_TOKEN_ID}:`;
      const entry: Task = { done: false, exit: 'OK' };
      this.#tasks.set(upid, entry);
      void (async () => {
        await sleep(this.actionMs);
        if (command !== 'start') this.setGuest(guest.vmid, 'stopped');
        if (command === 'reboot') await sleep(this.actionMs);
        if (command !== 'shutdown') this.setGuest(guest.vmid, 'running');
        entry.done = true;
      })();
      return json(upid);
    }
    error(501, `Method '${req.method} ${path}' not implemented`);
  }

  #interfaces(g: SimGuest): unknown[] {
    return [
      { name: 'lo', inet: '127.0.0.1/8', 'ip-addresses': [{ 'ip-address': '127.0.0.1' }] },
      { name: 'eth0', 'ip-addresses': [{ 'ip-address': g.ips[0] }, { 'ip-address': 'fe80::1' }] },
      { name: 'docker0', 'ip-addresses': [{ 'ip-address': '172.17.0.1' }] },
      { name: 'tailscale0', 'ip-addresses': [{ 'ip-address': g.ips[1] }] },
    ];
  }
  #uptime(g: SimGuest): number { return g.status === 'running' ? Math.round((Date.now() - g.startedAt) / 1000) : 0; }

  #nodeResource(n: SimNode): unknown {
    const base = { type: 'node', id: `node/${n.name}`, node: n.name };
    if (!n.online) return { ...base, status: 'offline' };
    return {
      ...base, status: 'online', cpu: wobble(n.load), maxcpu: n.cpus, mem: Math.round(n.memGb * GB * (0.4 + n.load)), maxmem: n.memGb * GB,
      disk: Math.round(n.diskGb * GB * 0.42), maxdisk: n.diskGb * GB, uptime: 41 * 86_400,
    };
  }
  #storageResources(members: SimNode[]): unknown[] {
    return members.flatMap((n) => this.storages.filter((s) => s.node === n.name || (s.shared && n.cluster)).map((s) => ({
      type: 'storage', id: `storage/${n.name}/${s.name}`, storage: s.name, node: n.name, shared: s.shared ? 1 : 0, plugintype: s.type,
      ...(n.online ? { status: 'available', disk: s.usedGb * GB, maxdisk: s.totalGb * GB } : { status: 'unknown' }),
    })));
  }
  #guestResource(g: SimGuest): unknown {
    const base = { type: g.type, id: `${g.type}/${g.vmid}`, vmid: g.vmid, node: g.node, name: g.name, template: g.template ? 1 : 0, lock: g.lock };
    if (!this.nodes.find((n) => n.name === g.node)!.online) return { ...base, status: 'unknown' };
    const status = Date.now() - g.changedAt < this.lagMs ? g.previous : g.status;
    const on = status === 'running';
    return {
      ...base, status, cpu: on ? wobble(g.load) : 0, maxcpu: g.cpus, mem: on ? Math.round(g.memGb * GB * (0.35 + g.load)) : 0, maxmem: g.memGb * GB,
      disk: g.type === 'lxc' ? Math.round(g.diskGb * GB * 0.38) : 0, maxdisk: g.diskGb * GB, uptime: this.#uptime(g),
    };
  }

  setGuest(vmid: number, status: 'running' | 'stopped'): void {
    const g = this.guests.find((x) => x.vmid === vmid)!;
    if (g.status === status) return;
    Object.assign(g, { previous: g.status, status, changedAt: Date.now() });
    if (status === 'running') g.startedAt = Date.now();
  }

  // ---------- Docker ----------

  async #docker(d: SimDocker, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const json = (code: number, data: unknown) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    const path = (req.url ?? '').split('?')[0]!;
    if (req.method === 'GET' && path === '/version') return json(200, { Version: '29.1.3', ApiVersion: '1.52' });
    if (req.method === 'GET' && path === '/containers/json') {
      return json(200, d.containers.map((c) => ({
        Id: c.id, Names: [`/${c.name}`], Image: c.image, Created: Math.round(c.created / 1000), State: c.state,
        Status: c.state === 'running'
          ? `Up ${ago(c.since)}${c.health ? ` (${c.health === 'starting' ? 'health: starting' : c.health})` : ''}`
          : c.state === 'restarting' ? `Restarting (${c.exitCode}) ${ago(c.since)} ago` : `Exited (${c.exitCode}) ${ago(c.since)} ago`,
        Ports: c.state === 'running' ? c.ports.flatMap(([PublicPort, PrivatePort, ip = '0.0.0.0', Type = 'tcp']) =>
          (ip === '0.0.0.0' ? ['0.0.0.0', '::'] : [ip]).map((IP) => ({ IP, PublicPort, PrivatePort, Type }))) : [],
        Labels: c.project ? {
          'com.docker.compose.project': c.project, 'com.docker.compose.service': c.service, 'com.docker.compose.container-number': '1',
          'com.docker.compose.oneoff': c.oneoff ? 'True' : 'False',
        } : {},
      })));
    }
    const stats = /^\/containers\/([^/]+)\/stats$/.exec(path);
    if (req.method === 'GET' && stats && this.statsAllowed) {
      const c = d.containers.find((x) => x.id === stats[1]);
      if (!c) return json(404, { message: 'No such container' });
      c.cpuUsed += wobble(c.cpu) * 4e9;
      const cache = 20 * 1024 ** 2;
      const system = Math.round(c.cpuUsed / c.cpu);
      return json(200, {
        cpu_stats: { cpu_usage: { total_usage: Math.round(c.cpuUsed) }, system_cpu_usage: system, online_cpus: 4 },
        memory_stats: { usage: c.memMb * 1024 ** 2 + cache, limit: 8 * GB, stats: { inactive_file: cache } },
      });
    }
    const match = /^\/containers\/([^/]+)\/(start|stop|restart)$/.exec(path);
    if (req.method !== 'POST' || !match || !d.canAct) { res.writeHead(403); res.end('Forbidden'); return; }
    const c = d.containers.find((x) => x.id === match[1] || x.name === match[1]);
    if (!c) return json(404, { message: `No such container: ${match[1]}` });
    await sleep(this.actionMs);
    const run = match[2] !== 'stop';
    Object.assign(c, { state: run ? 'running' : 'exited', since: Date.now(), exitCode: 0, health: run && c.health ? 'healthy' : c.health });
    res.writeHead(204);
    res.end();
  }

  find(name: string): SimContainer {
    const c = this.dockers.flatMap((d) => d.containers).find((x) => x.name === name);
    if (!c) throw new Error(`Container ${name} gibt es nicht`);
    return c;
  }
  setContainer(name: string, patch: Partial<SimContainer>): void { Object.assign(this.find(name), { since: Date.now(), ...patch }); }
  /** Wie "docker compose up --force-recreate": gleicher Name, neue ID. */
  recreate(name: string): void { this.setContainer(name, { id: newId(), created: Date.now(), state: 'running' }); }

  // ---------- ntfy ----------

  async #ntfy(req: http.IncomingMessage, res: http.ServerResponse, body: string): Promise<void> {
    if (req.method !== 'POST') { res.writeHead(404); res.end(); return; }
    const m = JSON.parse(body) as { topic: string; title: string; message: string; priority: number; tags: string[] };
    this.messages.unshift({ at: Date.now(), ...m });
    this.messages.length = Math.min(this.messages.length, 50);
    await sleep(this.ntfyDelayMs);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  }

  // ---------- Steuerung in der Oberfläche ----------

  #switches(): { id: string; label: string; active: boolean; run: (active: boolean) => void }[] {
    const media = this.dockers[0]!;
    const node = (name: string) => this.nodes.find((n) => n.name === name)!;
    const guest = this.guests.find((g) => g.vmid === 102)!;
    return [
      { id: 'node-pve1', label: 'Node pve1 fällt aus (mit docker-media)', active: !node('pve1').online, run: (on) => { node('pve1').online = !on; } },
      { id: 'node-mini', label: 'Proxmox-Host mini antwortet nicht', active: !node('mini').online, run: (on) => { node('mini').online = !on; } },
      { id: 'docker-media', label: 'Docker-Host docker-media hängt', active: media.mode === 'hang', run: (on) => { media.mode = on ? 'hang' : 'ok'; } },
      { id: 'lxc-pihole', label: 'LXC pihole stürzt ab', active: guest.status === 'stopped', run: (on) => this.setGuest(102, on ? 'stopped' : 'running') },
      { id: 'grafana', label: 'Container grafana stürzt ab', active: this.find('monitoring-grafana-1').state === 'exited', run: (on) => this.setContainer('monitoring-grafana-1', on ? { state: 'exited', exitCode: 137 } : { state: 'running' }) },
      { id: 'paperless', label: 'Healthcheck von paperless schlägt fehl', active: this.find('paperless-paperless-1').health === 'unhealthy', run: (on) => this.setContainer('paperless-paperless-1', { health: on ? 'unhealthy' : 'healthy' }) },
      { id: 'web', label: 'Weboberfläche von immich antwortet nicht (Container läuft)', active: !this.find('immich-server-1').web, run: (on) => { this.find('immich-server-1').web = !on; } },
      { id: 'storage', label: 'Speicher nas-backup läuft voll', active: this.storages[4]!.usedGb > 3200, run: (on) => { this.storages[4]!.usedGb = on ? 3420 : 2900; } },
      { id: 'router', label: 'Router (eigener Link) antwortet nicht', active: !this.routerUp, run: (on) => { this.routerUp = !on; } },
      { id: 'token', label: 'Proxmox-Token wird ungültig', active: !this.tokenValid, run: (on) => { this.tokenValid = !on; } },
      { id: 'ntfy', label: 'ntfy-Server ist nicht erreichbar', active: this.ntfyMode !== 'ok', run: (on) => { this.ntfyMode = on ? 'refuse' : 'ok'; } },
    ];
  }

  controls(): unknown {
    const pi = this.dockers[2]!;
    return {
      switches: this.#switches().map(({ id, label, active }) => ({ id, label, active })),
      actions: [
        { id: 'recreate', label: 'jellyfin neu erstellen (neue Container-ID)' },
        { id: 'add', label: 'Neuen Container auf raspberrypi anlegen' },
        ...(pi.containers.some((c) => c.name === 'uptime-kuma') ? [{ id: 'remove', label: 'uptime-kuma löschen' }] : []),
      ],
      messages: this.messages,
      lastPing: this.pings.at(-1) ?? null,
      hint: { address: '100.64.0.32:2375', tokenId: DEMO_TOKEN_ID },
    };
  }

  trigger(id: string): void {
    const toggle = this.#switches().find((s) => s.id === id);
    if (toggle) return toggle.run(!toggle.active);
    const pi = this.dockers[2]!;
    if (id === 'recreate') this.recreate('media-jellyfin-1');
    if (id === 'remove') pi.containers = pi.containers.filter((c) => c.name !== 'uptime-kuma');
    if (id === 'add') {
      const n = pi.containers.filter((c) => c.name.startsWith('homarr-test')).length + 1;
      pi.containers.push(container(`homarr-test-${n}`, 'nginx:alpine', [[8100 + n, 80]], null));
    }
  }
}
