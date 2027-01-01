import type { FullState, StatePatch } from '../shared/types.ts';

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method, headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new ApiError(0, 'Das Dashboard antwortet nicht.');
  }
  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok) {
    if (res.status === 401 && path !== '/login' && path !== '/passkeys/login') window.dispatchEvent(new Event('abgemeldet'));
    throw new ApiError(res.status, data?.error ?? `Fehler ${res.status}`);
  }
  return data as T;
}

export const errorText = (err: unknown): string => (err instanceof Error ? err.message : 'Unbekannter Fehler');

const SILENCE_MS = 40_000;

/** Hält die Live-Verbindung. Der Server schickt mindestens alle 15 Sekunden ein Lebenszeichen. */
export function connect(onState: (state: FullState) => void, onOnline: (online: boolean) => void): () => void {
  let source: EventSource | null = null;
  let state: FullState | null = null;
  let last = Date.now();
  let retry: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const open = () => {
    source?.close();
    if (closed) return;
    last = Date.now();
    source = new EventSource('/api/events');
    source.addEventListener('state', (e) => {
      last = Date.now();
      state = JSON.parse((e as MessageEvent<string>).data) as FullState;
      onState(state);
      onOnline(true);
    });
    source.addEventListener('patch', (e) => {
      last = Date.now();
      if (!state) return;
      state = applyPatch(state, JSON.parse((e as MessageEvent<string>).data) as StatePatch);
      onState(state);
    });
    source.addEventListener('ping', () => { last = Date.now(); });
    source.onerror = () => {
      onOnline(false);
      // EventSource gibt bei einem Fehlerstatus auf: Sitzung prüfen und selbst neu verbinden.
      if (source?.readyState !== EventSource.CLOSED || retry) return;
      retry = setTimeout(() => {
        retry = null;
        api('GET', '/state').catch(() => {});
        open();
      }, 3_000);
    };
  };
  const watchdog = setInterval(() => {
    if (Date.now() - last > SILENCE_MS) { onOnline(false); open(); }
  }, 5_000);
  const onVisible = () => { if (!document.hidden && Date.now() - last > 20_000) { onOnline(false); open(); } };
  document.addEventListener('visibilitychange', onVisible);
  open();
  return () => {
    closed = true;
    source?.close();
    clearInterval(watchdog);
    if (retry) clearTimeout(retry);
    document.removeEventListener('visibilitychange', onVisible);
  };
}

function applyPatch(state: FullState, patch: StatePatch): FullState {
  const next = { ...state, ...(patch.meta ? { meta: patch.meta } : {}) };
  for (const section of ['hosts', 'items', 'jobs', 'groups'] as const) {
    const changes = patch[section];
    if (!changes) continue;
    const copy: Record<string, unknown> = { ...state[section] };
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) delete copy[key]; else copy[key] = value;
    }
    (next as Record<string, unknown>)[section] = copy;
  }
  return next;
}
