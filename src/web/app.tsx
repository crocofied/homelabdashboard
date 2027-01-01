import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { Action, FullState, ItemView, SessionInfo } from '../shared/types.ts';
import { api, connect, errorText } from './api.ts';
import { ACTIONS, ConfirmAction } from './ui/actions.tsx';
import { Ctx, StatusDot, useApp, useMedia } from './ui/basics.tsx';
import { percent } from './format.ts';
import { machinesOf, problemsOf } from './sections.ts';
import { DemoPanel } from './views/demo.tsx';
import { History } from './views/history.tsx';
import { Infrastructure } from './views/infrastructure.tsx';
import { ItemDialog } from './views/item.tsx';
import { Login } from './views/login.tsx';
import { MaintenanceBanner } from './views/maintenance.tsx';
import { Settings } from './views/settings.tsx';
import { Overview, Start } from './views/start.tsx';

const PAGES = { '': 'Start', infrastruktur: 'Infrastruktur', verlauf: 'Verlauf', einstellungen: 'Einstellungen' } as const;
type Page = keyof typeof PAGES;
/** Ab dieser Breite stehen die Details neben der Seite statt in einem Fenster. */
const WIDE = '(min-width: 1180px)';

function usePage(): Page {
  const read = (): Page => { const p = location.hash.replace(/^#\/?/, '') as Page; return p in PAGES ? p : ''; };
  const [page, setPage] = useState(read);
  useEffect(() => {
    const update = () => { setPage(read()); window.scrollTo(0, 0); };
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, []);
  return page;
}

export function App() {
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(() => {
    api<SessionInfo>('GET', '/session').then((s) => { setSession(s); setFailed(false); }, () => setFailed(true));
  }, []);
  useEffect(() => {
    load();
    window.addEventListener('abgemeldet', load);
    return () => window.removeEventListener('abgemeldet', load);
  }, [load]);
  useEffect(() => {
    if (!failed) return;
    const timer = setInterval(load, 5_000);
    return () => clearInterval(timer);
  }, [failed, load]);

  if (!session) return <main class="center"><p class="muted">{failed ? 'Das Dashboard antwortet nicht. Neuer Versuch läuft …' : 'Wird geladen …'}</p></main>;
  if (!session.authenticated) return <Login setup={session.needsSetup} demo={session.demo} passkey={session.passkey} onDone={load} />;
  return <Shell />;
}

function Shell() {
  const page = usePage();
  const wide = useMedia(WIDE);
  const [state, setState] = useState<FullState | null>(null);
  const [online, setOnline] = useState(true);
  const [itemKey, setItemKey] = useState<string | null>(null);
  const [pending, setPending] = useState<{ key: string; action: Action } | null>(null);
  const [demoOpen, setDemoOpen] = useState(false);
  const [toasts, setToasts] = useState<{ id: number; text: string; kind: 'ok' | 'error' }[]>([]);
  const seenJobs = useRef(new Map<number, string>());

  const toast = useCallback((text: string, kind: 'ok' | 'error' = 'ok') => {
    const id = Date.now() + Math.random();
    setToasts((list) => [...list.slice(-3), { id, text, kind }]);
    setTimeout(() => setToasts((list) => list.filter((t) => t.id !== id)), kind === 'error' ? 9_000 : 4_000);
  }, []);

  useEffect(() => connect(setState, setOnline), []);
  // Als Popover liegen Rückmeldungen über offenen Dialogen; erneut öffnen holt sie nach vorn.
  const toastBox = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = toastBox.current;
    if (!box?.showPopover) return;
    if (box.matches(':popover-open')) box.hidePopover();
    if (toasts.length) box.showPopover();
  }, [toasts]);
  useEffect(() => { document.title = `${PAGES[page]} · Homelab-Zentrale`; setItemKey(null); }, [page]);

  // Ergebnis von Aktionen melden – auch wenn sie in einem anderen Tab gestartet wurden.
  useEffect(() => {
    if (!state) return;
    for (const job of Object.values(state.jobs)) {
      const before = seenJobs.current.get(job.id);
      seenJobs.current.set(job.id, job.status);
      if (before !== 'running' || job.status === 'running') continue;
      if (job.status === 'ok') toast(`${job.label} ${ACTIONS[job.action].done}`);
      else toast(`${job.label}: ${ACTIONS[job.action].label} fehlgeschlagen – ${job.message}`, 'error');
    }
  }, [state?.jobs]);

  if (!state) return <main class="center"><p class="muted">{online ? 'Verbinde …' : 'Keine Verbindung zum Dashboard. Neuer Versuch läuft …'}</p></main>;

  const item = itemKey ? state.items[itemKey] : undefined;
  const confirmItem = pending ? state.items[pending.key] : undefined;
  const problems = problemsOf(state).count;
  const hasContent = Object.keys(state.hosts).length + Object.keys(state.items).length > 0;
  const overview = wide && !item && page === '' && hasContent;
  const closeItem = () => {
    const key = itemKey;
    setItemKey(null);
    // Ist der Dienst inzwischen in eine andere Gruppe gewandert, findet der Browser den alten Knopf nicht mehr.
    setTimeout(() => { if (key && document.activeElement === document.body) document.querySelector<HTMLElement>(`[data-details="${CSS.escape(key)}"]`)?.focus(); });
  };
  const runAction = () => {
    const { key, action } = pending!;
    setPending(null);
    api('POST', '/actions', { key, action }).catch((err) => toast(errorText(err), 'error'));
  };

  return (
    <Ctx.Provider value={{
      state, toast, openItem: setItemKey, askAction: (i: ItemView, action: Action) => setPending({ key: i.key, action }),
    }}>
      <div class={`shell ${item && wide || overview ? 'with-pane' : ''}`}>
        <nav class="nav" aria-label="Hauptnavigation">
          {(Object.keys(PAGES) as Page[]).map((p) => (
            <a key={p} href={`#/${p}`} class={p === page ? 'active' : ''} aria-current={p === page ? 'page' : undefined}>
              <span>{PAGES[p]}</span>
              {p === '' && problems > 0 && <b class="badge" aria-label={`${problems} Probleme`}>{problems}</b>}
            </a>
          ))}
          <Machines />
          {state.meta.demo && <button type="button" class="demo-button" onClick={() => setDemoOpen(true)}>Demo</button>}
        </nav>
        <main class={online ? '' : 'frozen'}>
          {!online && <div class="banner" role="alert">Verbindung zum Dashboard verloren. Die Anzeige ist nicht aktuell, neuer Versuch läuft …</div>}
          <MaintenanceBanner />
          {page === '' && <Start overview={!wide} />}
          {page === 'infrastruktur' && <Infrastructure />}
          {page === 'verlauf' && <History />}
          {page === 'einstellungen' && <Settings />}
        </main>
        {overview && <aside class="pane" aria-label="Übersicht"><Overview history /></aside>}
        {item && <ItemDialog key={item.key} item={item} pane={wide} onClose={closeItem} />}
      </div>
      {confirmItem && <ConfirmAction item={confirmItem} action={pending!.action} onConfirm={runAction} onClose={() => setPending(null)} />}
      {demoOpen && <DemoPanel onClose={() => setDemoOpen(false)} />}
      <div class="toasts" ref={toastBox} popover="manual" aria-live="polite">{toasts.map((t) => <div key={t.id} class={`toast ${t.kind}`}>{t.text}</div>)}</div>
    </Ctx.Provider>
  );
}

/** Die echten Rechner mit ihrer CPU-Last */
function Machines() {
  const machines = machinesOf(useApp().state);
  if (!machines.length) return null;
  return (
    <div class="machines"><h2>Hosts</h2>
      {machines.map((m) => <a key={m.key} href="#/infrastruktur"><span>{m.name}</span>
        {m.tone === 'ok' ? <span>{percent(m.cpu)}</span> : <span title={m.text}><StatusDot tone={m.tone} /><span class="sr-only">{m.text}</span></span>}</a>)}
    </div>
  );
}
