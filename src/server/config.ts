export interface Config {
  demo: boolean;
  dataDir: string;
  listenHost: string;
  port: number;
  secretKey: string;
  pollMs: number;
  timeoutMs: number;
  alertDelayMs: number;
  recoverMs: number;
  /** Abstand der Web-Prüfungen pro Dienst */
  probeMs: number;
  /** Abstand der Lebenszeichen des Totmannschalters */
  pingMs: number;
}

const DEMO_KEY = 'demo-modus-schluessel-nur-fuer-simulierte-daten';
const WILDCARDS = new Set(['0.0.0.0', '::', '[::]', '*', '0', '']);

function seconds(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback * 1000;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min) throw new Error(`${name} muss eine Zahl ab ${min} sein (ist: "${raw}").`);
  return n * 1000;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const demo = env.DEMO === '1' || env.DEMO === 'true';

  // compose.yaml reicht BIND_IP durch, damit eine versehentliche Freigabe an alle Netze auffällt.
  if (env.BIND_IP !== undefined && WILDCARDS.has(env.BIND_IP.trim())) {
    throw new Error(
      'BIND_IP darf nicht leer oder 0.0.0.0 sein. Trage in .env die Tailscale-IP dieses Geräts ein (tailscale ip -4).',
    );
  }

  const secretKey = env.SECRET_KEY ?? (demo ? DEMO_KEY : '');
  if (secretKey.length < 32) {
    throw new Error('SECRET_KEY fehlt oder ist kürzer als 32 Zeichen. Erzeugen mit: openssl rand -hex 32');
  }

  const port = Number(env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`PORT ist ungültig: "${env.PORT}"`);

  return {
    demo,
    dataDir: env.DATA_DIR ?? './data',
    listenHost: env.LISTEN_HOST ?? '127.0.0.1',
    port,
    secretKey,
    pollMs: seconds(env, 'POLL_SECONDS', demo ? 3 : 10, 1),
    timeoutMs: seconds(env, 'TIMEOUT_SECONDS', demo ? 3 : 8, 1),
    alertDelayMs: seconds(env, 'ALERT_DELAY_SECONDS', demo ? 20 : 120, 0),
    recoverMs: seconds(env, 'RECOVER_SECONDS', demo ? 5 : 30, 0),
    probeMs: seconds(env, 'PROBE_SECONDS', demo ? 5 : 60, 1),
    pingMs: seconds(env, 'PING_SECONDS', demo ? 5 : 60, 1),
  };
}
