import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import type { Duplex } from 'node:stream';

export type ErrorCode =
  | 'timeout' | 'refused' | 'dns' | 'unreachable' | 'tls' | 'auth' | 'permission' | 'protocol' | 'http';

/** Fehler mit einem Text, der so in der Oberfläche stehen darf. Enthält nie Zugangsdaten. */
export class HostError extends Error {
  code: ErrorCode;
  status: number | null;
  constructor(code: ErrorCode, message: string, status: number | null = null) {
    super(message);
    this.code = code;
    this.status = status;
  }
  /** Lag es an der Verbindung (dann lohnt eine andere Cluster-Adresse)? */
  get isConnection(): boolean {
    return ['timeout', 'refused', 'dns', 'unreachable', 'tls'].includes(this.code) || (this.status ?? 0) >= 500;
  }
}

/** Nur für den Demo-Modus und Tests: leitet simulierte Adressen auf lokale Ports um. */
export type Dialer = (host: string, port: number) => { host: string; port: number } | null;
let dialer: Dialer | null = null;
export function setDialer(next: Dialer | null): void { dialer = next; }

const bare = (host: string): string => host.replace(/^\[|\]$/g, '');
function target(host: string, port: number): { host: string; port: number } {
  return dialer?.(bare(host), port) ?? { host: bare(host), port };
}

export function normalizeFingerprint(value: string): string | null {
  const hex = value.replace(/^sha-?256[:= ]*/i, '').replace(/[^0-9a-f]/gi, '').toUpperCase();
  return hex.length === 64 ? hex.match(/../g)!.join(':') : null;
}

type ConnectCallback = (err: Error | null, stream?: Duplex) => void;
type ConnectOptions = { host?: string | null; hostname?: string | null; port?: number | string | null; servername?: string };

function makeAgent(secure: boolean, fingerprint: string | null, connectTimeoutMs: number, probeOnly = false): http.Agent {
  const connect = (options: ConnectOptions, callback: ConnectCallback): undefined => {
    const host = options.host ?? options.hostname ?? 'localhost';
    const dial = target(host, Number(options.port));
    let settled = false;
    const finish = (err: Error | null, socket?: net.Socket) => {
      if (settled) return;
      settled = true;
      if (err) return callback(err);
      socket!.setTimeout(0);
      callback(null, socket);
    };

    const socket = secure
      ? tls.connect({
          ...dial,
          servername: net.isIP(bare(host)) ? '' : bare(host),
          ALPNProtocols: ['http/1.1'],
          // Nur mit hinterlegtem Fingerprint entfällt die CA-Prüfung – dafür gilt dann exakt dieses eine Zertifikat.
          // Ausnahme probeOnly: reine Erreichbarkeitsprüfung, siehe probeUrl().
          rejectUnauthorized: fingerprint === null && !probeOnly,
        })
      : net.connect(dial);

    socket.setTimeout(connectTimeoutMs, () => {
      const err = new HostError('timeout', 'Zeitüberschreitung beim Verbinden');
      socket.destroy(err);
      finish(err);
    });
    socket.once('error', (err) => finish(err));
    socket.once('close', () => finish(new HostError('unreachable', 'Verbindung wurde geschlossen')));
    socket.once(secure ? 'secureConnect' : 'connect', () => {
      if (secure && fingerprint !== null) {
        // Vor dem ersten gesendeten Byte prüfen: Der Token geht nie an einen fremden Server.
        const seen = (socket as tls.TLSSocket).getPeerCertificate().fingerprint256;
        if (!seen || seen.toUpperCase() !== fingerprint) {
          const err = new HostError('tls', 'Zertifikat passt nicht zum hinterlegten Fingerprint');
          finish(err);
          socket.destroy();
          return;
        }
      }
      finish(null, socket);
    });
    return undefined;
  };

  const agent = secure
    ? new https.Agent({ keepAlive: true, maxSockets: 6, maxCachedSessions: 0 })
    : new http.Agent({ keepAlive: true, maxSockets: 6 });
  (agent as unknown as { createConnection: typeof connect }).createConnection = connect;
  return agent;
}

const TLS_CODES = /^(ERR_TLS|ERR_SSL|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_|EPROTO|HOSTNAME_MISMATCH)/;

export function toHostError(err: unknown): HostError {
  if (err instanceof HostError) return err;
  const e = err as NodeJS.ErrnoException;
  const code = e?.code ?? '';
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError' || code === 'ETIMEDOUT') {
    return new HostError('timeout', 'Zeitüberschreitung – keine Antwort');
  }
  if (code === 'ECONNREFUSED') return new HostError('refused', 'Verbindung abgelehnt – läuft der Dienst auf diesem Port?');
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return new HostError('dns', 'Name konnte nicht aufgelöst werden');
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') return new HostError('tls', 'Zertifikat ist für einen anderen Namen ausgestellt');
  if (code === 'CERT_HAS_EXPIRED') return new HostError('tls', 'Zertifikat ist abgelaufen');
  if (code === 'EPROTO' || code.startsWith('ERR_SSL')) return new HostError('tls', 'TLS-Verbindung fehlgeschlagen – spricht der Port HTTPS?');
  if (TLS_CODES.test(code)) return new HostError('tls', 'Zertifikat ist nicht vertrauenswürdig (selbstsigniert?)');
  if (code.startsWith('HPE_')) return new HostError('protocol', 'Unerwartete Antwort – kein HTTP auf diesem Port?');
  return new HostError('unreachable', 'Nicht erreichbar');
}

export interface ClientResponse {
  status: number;
  statusText: string;
  text: string;
  json(): unknown;
}

export interface RequestOptions {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

class StaleConnection extends HostError {
  constructor() { super('unreachable', 'Verbindung wurde unterbrochen'); }
}

const MAX_BODY = 20 * 1024 * 1024;

/** HTTP-Client für genau eine Gegenstelle, mit hartem Zeitlimit pro Anfrage. */
export class HttpClient {
  readonly base: URL;
  #agent: http.Agent;
  #timeoutMs: number;

  constructor(base: string, fingerprint: string | null, timeoutMs: number) {
    this.base = new URL(base);
    this.#timeoutMs = timeoutMs;
    this.#agent = makeAgent(this.base.protocol === 'https:', fingerprint, timeoutMs);
  }

  async request(path: string, options: RequestOptions = {}): Promise<ClientResponse> {
    try {
      return await this.#send(path, options);
    } catch (err) {
      // Die Gegenstelle hat eine wiederverwendete Leerlauf-Verbindung gerade geschlossen: kein Ausfall, einmal neu versuchen.
      if (err instanceof StaleConnection && (options.method ?? 'GET') === 'GET') return await this.#send(path, options);
      throw err;
    }
  }

  #send(path: string, options: RequestOptions): Promise<ClientResponse> {
    const url = new URL(path, this.base);
    const lib = url.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      const fail = (err: unknown) => {
        const code = (err as NodeJS.ErrnoException)?.code;
        reject(req.reusedSocket && (code === 'ECONNRESET' || code === 'EPIPE') ? new StaleConnection() : toHostError(err));
      };
      const req = lib.request(url, {
        agent: this.#agent,
        method: options.method ?? 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'homelab-zentrale',
          ...(options.body !== undefined || options.method === 'POST'
            ? { 'Content-Length': String(Buffer.byteLength(options.body ?? '')) } : {}),
          ...options.headers,
        },
        signal: AbortSignal.timeout(options.timeoutMs ?? this.#timeoutMs),
      }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BODY) req.destroy(new HostError('protocol', 'Antwort ist zu groß'));
          else chunks.push(chunk);
        });
        res.on('error', fail);
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            statusText: res.statusMessage ?? '',
            text,
            json() {
              try { return JSON.parse(text); } catch {
                throw new HostError('protocol', 'Antwort ist kein gültiges JSON – stimmt die Adresse?');
              }
            },
          });
        });
      });
      req.on('error', fail);
      req.end(options.body);
    });
  }

  close(): void { this.#agent.destroy(); }
}

/**
 * Prüft, ob unter einer Adresse ein Webserver antwortet. Es zählt nur der Status; Inhalte werden verworfen.
 * Das Zertifikat wird dabei nicht geprüft, denn viele Dienste im Homelab sind selbstsigniert. Dafür wird auch
 * nichts Vertrauliches gesendet: keine Anmeldung, und Benutzer, Passwort und Parameter der Adresse entfallen.
 */
export function probeUrl(address: string, timeoutMs: number): Promise<number> {
  const url = new URL(address);
  url.username = url.password = url.search = url.hash = '';
  const secure = url.protocol === 'https:';
  const agent = makeAgent(secure, null, timeoutMs, true);
  return new Promise<number>((resolve, reject) => {
    const req = (secure ? https : http).request(url, {
      agent, signal: AbortSignal.timeout(timeoutMs), headers: { Accept: 'text/html,*/*', 'User-Agent': 'homelab-zentrale', Connection: 'close' },
    }, (res) => { resolve(res.statusCode ?? 0); res.destroy(); });
    req.on('error', (err) => reject(toHostError(err)));
    req.end();
  }).finally(() => agent.destroy());
}

/** Liest nur das Zertifikat aus. Es werden keine Anfragen und keine Zugangsdaten gesendet. */
export function readFingerprint(url: string, timeoutMs: number): Promise<string | null> {
  const { hostname, port } = new URL(url);
  return new Promise((resolve) => {
    const socket = tls.connect({
      ...target(hostname, Number(port || 443)),
      servername: net.isIP(bare(hostname)) ? '' : hostname,
      rejectUnauthorized: false,
    });
    const done = (value: string | null) => { socket.destroy(); resolve(value); };
    socket.setTimeout(timeoutMs, () => done(null));
    socket.once('error', () => done(null));
    socket.once('secureConnect', () => done(socket.getPeerCertificate().fingerprint256?.toUpperCase() ?? null));
  });
}
