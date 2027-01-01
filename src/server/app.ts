import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono, type Context, type Next } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { streamSSE } from 'hono/streaming';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import type { Action, HostInput, LayoutInput, MonitoringSettings, PrefsPatch, SessionInfo, StatePatch } from '../shared/types.ts';
import { Auth, SESSION_MS, TooManyAttempts } from './auth.ts';
import type { DemoWorld } from './demo/world.ts';
import { InputError } from './hosts.ts';
import { HostError } from './http.ts';
import type { Hub } from './hub.ts';
import type { IconStore } from './icons.ts';
import { log } from './log.ts';
import type { Monitoring } from './monitoring.ts';
import type { Notifier, NtfyInput } from './ntfy.ts';
import { siteFor, type Passkeys, type Site } from './passkeys.ts';
import type { Watchdog, WatchdogInput } from './watchdog.ts';

export interface AppDeps {
  auth: Auth;
  hub: Hub;
  notifier: Notifier;
  monitoring: Monitoring;
  watchdog: Watchdog;
  passkeys: Passkeys;
  icons: IconStore;
  demo: DemoWorld | null;
  clientAddress: (c: Context) => string;
}

const COOKIE = 'hz_session';
const HEARTBEAT_MS = 15_000;
const WEB_ROOT = fileURLToPath(new URL('../../dist/web', import.meta.url));
const CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:", "font-src 'self'", "connect-src 'self'", "manifest-src 'self'",
  "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'",
].join('; ');

export function createApp({ auth, hub, notifier, monitoring, watchdog, passkeys, icons, demo, clientAddress }: AppDeps): Hono {
  const app = new Hono();
  const body = async <T>(c: Context): Promise<T> => {
    const data: unknown = await c.req.json().catch(() => null);
    if (typeof data !== 'object' || data === null || Array.isArray(data)) throw new InputError('Ungültige Anfrage.');
    return data as T;
  };
  const isHttps = (c: Context) => c.req.header('x-forwarded-proto') === 'https';
  const startSession = (c: Context) => setCookie(c, COOKIE, auth.createSession(), {
    httpOnly: true, sameSite: 'Strict', path: '/', maxAge: SESSION_MS / 1000, secure: isHttps(c),
  });

  app.onError((err, c) => {
    if (err instanceof InputError) return c.json({ error: err.message }, 400);
    if (err instanceof TooManyAttempts) return c.json({ error: err.message }, 429, { 'Retry-After': String(err.seconds) });
    if (err instanceof HostError) return c.json({ error: err.message }, 502);
    // Keine Details ausgeben: Die Meldung könnte Eingaben enthalten.
    log.error(`Interner Fehler bei ${c.req.method} ${c.req.path}: ${err.name}\n${(err.stack ?? '').split('\n').slice(1, 4).join('\n')}`);
    return c.json({ error: 'Interner Fehler. Details stehen im Log des Containers.' }, 500);
  });

  app.use(async (c: Context, next: Next) => {
    await next();
    c.header('Content-Security-Policy', CSP);
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Frame-Options', 'DENY');
    if (c.req.path.startsWith('/api/')) c.header('Cache-Control', 'no-store');
  });

  app.get('/healthz', (c) => c.text('ok'));

  app.use('/api/*', bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: 'Anfrage ist zu groß.' }, 413) }));

  // Schutz vor fremden Webseiten (CSRF), zusätzlich zu SameSite=Strict.
  app.use('/api/*', async (c, next) => {
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      const origin = c.req.header('origin');
      const hosts = [c.req.header('host'), c.req.header('x-forwarded-host')];
      const sameOrigin = !origin || (URL.canParse(origin) && hosts.includes(new URL(origin).host));
      if (!sameOrigin || !c.req.header('content-type')?.startsWith('application/json')) {
        return c.json({ error: 'Anfrage abgelehnt.' }, 403);
      }
    }
    return next();
  });

  const hostnameOf = (c: Context) => {
    const host = c.req.header('x-forwarded-host') ?? c.req.header('host') ?? '';
    return URL.canParse(`http://${host}`) ? new URL(`http://${host}`).hostname : '';
  };
  /** Der Origin-Header ist oben bereits gegen den Hostnamen der Anfrage geprüft. */
  const siteOf = (c: Context): Site => {
    const site = siteFor(c.req.header('origin'));
    if (!site) throw new InputError('Passkeys funktionieren nur über die HTTPS-Adresse, z. B. mit "tailscale serve".');
    return site;
  };

  app.get('/api/session', (c) => c.json<SessionInfo>({
    needsSetup: auth.needsSetup, authenticated: auth.isValid(getCookie(c, COOKIE)), demo: demo !== null,
    passkey: !auth.needsSetup && passkeys.existsFor(hostnameOf(c)),
  }));
  app.post('/api/setup', async (c) => {
    await auth.setup((await body<{ password: unknown }>(c)).password);
    startSession(c);
    log.info('Passwort festgelegt');
    return c.json({ ok: true });
  });
  app.post('/api/login', async (c) => {
    const client = clientAddress(c);
    if (!(await auth.login((await body<{ password: unknown }>(c)).password, client))) {
      log.warn(`Fehlgeschlagene Anmeldung von ${client}`);
      return c.json({ error: 'Passwort ist falsch.' }, 401);
    }
    startSession(c);
    return c.json({ ok: true });
  });

  app.post('/api/passkeys/login-options', async (c) => c.json(await passkeys.loginOptions(siteOf(c))));
  app.post('/api/passkeys/login', async (c) => {
    if (auth.needsSetup || !(await passkeys.login(siteOf(c), await body<AuthenticationResponseJSON>(c)))) {
      log.warn(`Fehlgeschlagene Anmeldung mit Passkey von ${clientAddress(c)}`);
      return c.json({ error: 'Dieser Passkey wird nicht akzeptiert.' }, 401);
    }
    startSession(c);
    return c.json({ ok: true });
  });

  // ---------- Ab hier nur mit Anmeldung ----------
  app.use('/api/*', async (c, next) => {
    if (!auth.isValid(getCookie(c, COOKIE))) return c.json({ error: 'Nicht angemeldet.' }, 401);
    return next();
  });

  app.post('/api/logout', (c) => {
    auth.endSession(getCookie(c, COOKIE));
    deleteCookie(c, COOKIE, { path: '/' });
    return c.json({ ok: true });
  });
  app.post('/api/password', async (c) => {
    const { current, next } = await body<{ current: unknown; next: unknown }>(c);
    if (!(await auth.changePassword(current, next, clientAddress(c)))) return c.json({ error: 'Das aktuelle Passwort ist falsch.' }, 400);
    startSession(c);
    log.info('Passwort geändert, alle anderen Sitzungen beendet');
    return c.json({ ok: true });
  });

  app.get('/api/state', (c) => c.json(hub.state()));

  app.get('/api/events', (c) => {
    const token = getCookie(c, COOKIE);
    c.header('X-Accel-Buffering', 'no');
    return streamSSE(c, async (stream) => {
      let pending: StatePatch[] = [];
      let wake: () => void = () => {};
      let open = true;
      const { state, unsubscribe } = hub.subscribe((patch) => { pending.push(patch); wake(); });
      stream.onAbort(() => { open = false; unsubscribe(); wake(); });
      try {
        await stream.writeSSE({ event: 'state', data: JSON.stringify(state) });
        while (open && auth.isValid(token)) {
          if (!pending.length) {
            let timer: NodeJS.Timeout | undefined;
            await new Promise<void>((resolve) => { wake = resolve; timer = setTimeout(resolve, HEARTBEAT_MS); });
            clearTimeout(timer);
          }
          if (!open) break;
          const batch = pending;
          pending = [];
          // Langsame Verbindung: lieber einmal den Gesamtstand als einen langen Rückstau senden.
          if (batch.length > 20) await stream.writeSSE({ event: 'state', data: JSON.stringify(hub.state()) });
          else if (batch.length) for (const patch of batch) await stream.writeSSE({ event: 'patch', data: JSON.stringify(patch) });
          else await stream.writeSSE({ event: 'ping', data: '1' });
        }
      } finally {
        unsubscribe();
      }
    });
  });

  app.post('/api/prefs', async (c) => {
    const { key, ...patch } = await body<PrefsPatch & { key: string }>(c);
    for (const field of ['name', 'icon', 'url'] as const) {
      if (patch[field] != null && typeof patch[field] !== 'string') throw new InputError('Ungültige Anfrage.');
    }
    if (patch.groupId != null && !Number.isInteger(patch.groupId)) throw new InputError('Ungültige Anfrage.');
    for (const field of ['visible', 'favorite', 'muted', 'important', 'probe'] as const) {
      if (patch[field] != null && typeof patch[field] !== 'boolean') throw new InputError('Ungültige Anfrage.');
    }
    hub.setPrefs(String(key), patch);
    return c.json({ ok: true });
  });
  app.post('/api/actions', async (c) => {
    const { key, action } = await body<{ key: string; action: Action }>(c);
    if (!['start', 'stop', 'restart'].includes(action)) throw new InputError('Unbekannte Aktion.');
    return c.json({ job: hub.act(String(key), action) }, 202);
  });

  app.post('/api/layout', async (c) => {
    const { section, keys } = await body<LayoutInput>(c);
    const validSection = section === null || section === 'favorites' || Number.isInteger(section);
    if (!validSection || !Array.isArray(keys) || keys.length > 1000 || keys.some((k) => typeof k !== 'string')) throw new InputError('Ungültige Anfrage.');
    hub.arrange({ section, keys: [...new Set(keys)] });
    return c.json({ ok: true });
  });
  app.post('/api/groups', async (c) => c.json({ id: hub.addGroup((await body<{ name: unknown }>(c)).name) }));
  app.put('/api/groups/order', async (c) => { hub.orderGroups((await body<{ ids: unknown }>(c)).ids); return c.json({ ok: true }); });
  app.put('/api/groups/:id', async (c) => { hub.renameGroup(Number(c.req.param('id')), (await body<{ name: unknown }>(c)).name); return c.json({ ok: true }); });
  app.delete('/api/groups/:id', (c) => { hub.removeGroup(Number(c.req.param('id'))); return c.json({ ok: true }); });
  app.post('/api/links', async (c) => { const { name, url } = await body<{ name: unknown; url: unknown }>(c); return c.json({ key: hub.addLink(name, url) }); });
  app.delete('/api/links/:id', (c) => { hub.removeLink(Number(c.req.param('id'))); return c.json({ ok: true }); });

  app.get('/api/history', (c) => c.json(hub.history()));
  app.post('/api/maintenance', async (c) => {
    const { hostId, minutes } = await body<{ hostId: number | null; minutes: number | null }>(c);
    if ((hostId !== null && !Number.isInteger(hostId)) || (minutes !== null && typeof minutes !== 'number')) throw new InputError('Ungültige Anfrage.');
    hub.setMaintenance(hostId, minutes === null ? null : Date.now() + minutes * 60_000);
    return c.json({ ok: true });
  });
  app.get('/api/monitoring', (c) => c.json(monitoring.options));
  app.put('/api/monitoring', async (c) => {
    monitoring.save(await body<MonitoringSettings>(c));
    hub.reevaluate();
    return c.json(monitoring.options);
  });

  const watchdogInput = async (c: Context): Promise<WatchdogInput> => {
    const { enabled, url } = await body<WatchdogInput>(c);
    if (url != null && typeof url !== 'string') throw new InputError('Ungültige Anfrage.');
    return { enabled: enabled === true, url };
  };
  app.get('/api/watchdog', (c) => c.json(watchdog.settings));
  app.put('/api/watchdog', async (c) => { watchdog.save(await watchdogInput(c)); return c.json(watchdog.settings); });
  app.post('/api/watchdog/test', async (c) => { await watchdog.test(await watchdogInput(c)); return c.json({ ok: true }); });

  app.get('/api/passkeys', (c) => c.json(passkeys.list()));
  app.post('/api/passkeys/register-options', async (c) => {
    // Ein Passkey ist ein dauerhafter Zugang: Eine offene Sitzung allein reicht dafür nicht.
    const site = siteOf(c);
    if (!(await auth.login((await body<{ password: unknown }>(c)).password, clientAddress(c)))) return c.json({ error: 'Passwort ist falsch.' }, 400);
    return c.json(await passkeys.registrationOptions(site));
  });
  app.post('/api/passkeys/register', async (c) => {
    const { name, response } = await body<{ name: unknown; response: RegistrationResponseJSON }>(c);
    await passkeys.register(siteOf(c), name, response);
    log.info('Passkey hinzugefügt');
    return c.json(passkeys.list());
  });
  app.post('/api/passkeys/remove', async (c) => {
    passkeys.remove(String((await body<{ id: string }>(c)).id));
    log.info('Passkey entfernt');
    return c.json(passkeys.list());
  });

  app.post('/api/hosts/test', async (c) => c.json(await hub.testHost(await body<HostInput>(c))));
  app.post('/api/hosts', async (c) => c.json({ id: hub.saveHost(await body<HostInput>(c)) }));
  app.delete('/api/hosts/:id', (c) => { hub.removeHost(Number(c.req.param('id'))); return c.json({ ok: true }); });

  const ntfyInput = async (c: Context): Promise<NtfyInput> => {
    const input = await body<NtfyInput>(c);
    if (typeof input.server !== 'string' || typeof input.topic !== 'string' || (input.token != null && typeof input.token !== 'string')) {
      throw new InputError('Ungültige Anfrage.');
    }
    return { enabled: input.enabled === true, server: input.server, topic: input.topic, token: input.token };
  };
  app.get('/api/notifications', (c) => c.json(notifier.settings));
  app.put('/api/notifications', async (c) => { notifier.save(await ntfyInput(c)); return c.json(notifier.settings); });
  app.post('/api/notifications/test', async (c) => { await notifier.test(await ntfyInput(c)); return c.json({ ok: true }); });

  app.get('/api/icons', (c) => c.json(icons.search(c.req.query('q') ?? '')));

  if (demo) {
    app.get('/api/demo', (c) => c.json(demo.controls()));
    app.post('/api/demo', async (c) => { demo.trigger(String((await body<{ id: string }>(c)).id)); return c.json(demo.controls()); });
  }
  app.all('/api/*', (c) => c.json({ error: 'Nicht gefunden.' }, 404));

  app.get('/icons/:file', (c) => {
    const svg = icons.svg(c.req.param('file').replace(/\.svg$/, ''));
    return svg ? c.body(svg, 200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=604800' }) : c.notFound();
  });

  if (existsSync(WEB_ROOT)) {
    app.use('/*', serveStatic({
      root: WEB_ROOT,
      onFound: (path, c) => { c.header('Cache-Control', path.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'); },
    }));
  } else {
    app.get('/', (c) => c.text('Oberfläche ist noch nicht gebaut: npm run build', 503));
  }
  return app;
}
