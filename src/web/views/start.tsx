import { useEffect, useRef, useState } from 'preact/hooks';
import type { HostView, ItemView } from '../../shared/types.ts';
import { api, errorText } from '../api.ts';
import { clock, count, kindLabel, percent, statusText, tone } from '../format.ts';
import { problemsOf, sectionsOf, servicesOf } from '../sections.ts';
import { Dialog, Field, Glyph, Notice, Ring, StatusDot, useApp, useTask } from '../ui/basics.tsx';
import { Arrange } from './arrange.tsx';
import { useHistory, Outages } from './history.tsx';
import { MaintenanceDialog } from './maintenance.tsx';

const matches = (item: ItemView, host: HostView | undefined, query: string): boolean => {
  const text = [item.displayName, item.name, host?.name, item.container?.image, item.container?.project, item.kind === 'link' ? item.url : '', ...(item.guest?.ips ?? [])].join(' ').toLowerCase();
  return query.toLowerCase().split(/\s+/).every((word) => text.includes(word));
};

export function Start({ overview }: { overview: boolean }) {
  const { state } = useApp();
  const [query, setQuery] = useState('');
  const [showHidden, setShowHidden] = useState(false);
  const [arranging, setArranging] = useState(false);
  const [dialog, setDialog] = useState<'link' | 'maintenance' | null>(null);
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const focus = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || (e.target as HTMLElement).closest('input,textarea,select,dialog')) return;
      e.preventDefault();
      search.current?.focus();
    };
    window.addEventListener('keydown', focus);
    return () => window.removeEventListener('keydown', focus);
  }, []);

  const hosts = Object.values(state.hosts);
  const dialogs = <>
    {dialog === 'link' && <AddLink onClose={() => setDialog(null)} />}
    {dialog === 'maintenance' && <MaintenanceDialog onClose={() => setDialog(null)} />}
  </>;
  if (arranging) return <><Arrange onDone={() => setArranging(false)} onAddLink={() => setDialog('link')} />{dialogs}</>;

  const services = servicesOf(state);
  if (!hosts.length && !services.length) {
    return (
      <section class="empty">
        <h1>Noch keine Hosts</h1>
        <p>Trage deinen Proxmox- oder Docker-Host ein. Alles, was darauf läuft, erscheint danach von selbst.</p>
        <a class="button primary" href="#/einstellungen">Ersten Host eintragen</a>
        <button type="button" class="button quiet center-self" onClick={() => setDialog('link')}>Oder einen eigenen Link anlegen</button>
        {dialogs}
      </section>
    );
  }

  const q = query.trim();
  // Die Suche findet auch Ausgeblendetes.
  const shown = services.filter((i) => (i.visible || showHidden || q) && (!q || matches(i, state.hosts[i.hostId], q)));
  const sections = sectionsOf(state, shown).filter((s) => s.items.length);
  const hiddenCount = services.filter((i) => !i.visible).length;

  return (
    <>
      <label class="search">
        <input ref={search} type="search" placeholder="Dienst suchen" aria-label="Dienst suchen" value={query} onInput={(e) => setQuery(e.currentTarget.value)} /><kbd aria-hidden="true">/</kbd>
      </label>
      {overview && !q && <Overview />}
      <div class="groups">
        {sections.map((s) => (
          <section key={String(s.id)}>{(sections.length > 1 || s.id !== null) && <h2>{s.title}</h2>}<div class="tiles">{s.items.map((i) => <Tile key={i.key} item={i} />)}</div></section>
        ))}
      </div>
      {!shown.length && <p class="muted">{q ? `Kein Dienst passt zu „${q}“.` : 'Keine sichtbaren Dienste.'}</p>}
      {!q && (
        <div class="row page-tools">
          <button type="button" class="button quiet" onClick={() => setArranging(true)}>Anordnen</button>
          <button type="button" class="button quiet" onClick={() => setDialog('link')}>Eigener Link</button>
          <button type="button" class="button quiet" onClick={() => setDialog('maintenance')}>Wartung</button>
          {hiddenCount > 0 && <button type="button" class="button quiet" onClick={() => setShowHidden(!showHidden)}>
            {showHidden ? 'Ausgeblendete verbergen' : `${count(hiddenCount, 'ausgeblendeten Dienst', 'ausgeblendete Dienste')} zeigen`}
          </button>}
        </div>
      )}
      {dialogs}
    </>
  );
}

/** Gesamtzustand mit allem, was gerade Aufmerksamkeit braucht. */
export function Overview({ history = false }: { history?: boolean }) {
  const { state, openItem } = useApp();
  const services = servicesOf(state);
  const { hosts: lostHosts, broken, full, count: problems } = problemsOf(state);
  const affected = (h: HostView) => services.filter((i) => i.hostId === h.id).length;
  return (
    <div class="overview">
      <header>
        <h1>{problems ? count(problems, 'Problem', 'Probleme') : 'Alles läuft'}</h1>
        <p class="muted">{count(services.filter((i) => i.kind !== 'link' && i.status === 'ok').length, 'Dienst läuft', 'Dienste laufen')} auf {count(Object.keys(state.hosts).length, 'Host', 'Hosts')}</p>
      </header>
      {problems > 0 && (
        <section class="problems" aria-label="Probleme">
          {lostHosts.map((h) => (
            <a key={h.id} class="problem-card lost" href="#/infrastruktur">
              <StatusDot tone="lost" /><span><strong>{h.name}</strong> nicht erreichbar
                <small>{h.error}. Letzte Daten: {clock(h.lastDataAt)}{affected(h) > 0 && `, betrifft ${count(affected(h), 'Dienst', 'Dienste')}`}</small></span>
            </a>
          ))}
          {broken.map((i) => (
            <button type="button" key={i.key} class="problem-card" onClick={() => openItem(i.key)}>
              <StatusDot tone="problem" /><span><strong>{i.displayName}</strong> {statusText(i, state.hosts[i.hostId]).toLowerCase()}
                <small>{kindLabel(i)}{i.hostId > 0 && ` auf ${state.hosts[i.hostId]?.name}`}{i.downSince && `, seit ${clock(i.downSince)}`}{i.muted && ', stumm'}</small></span>
            </button>
          ))}
          {full.map((i) => (
            <button type="button" key={i.key} class="problem-card disk" onClick={() => openItem(i.key)}>
              <StatusDot tone="busy" /><span><strong>{i.displayName}</strong> Speicher fast voll
                <small>{kindLabel(i)} auf {state.hosts[i.hostId]?.name}{i.metrics?.disk && i.metrics.maxDisk ? `, zu ${percent(i.metrics.disk / i.metrics.maxDisk)} belegt` : ''}{i.muted && ', stumm'}</small></span>
            </button>
          ))}
        </section>
      )}
      {history && <RecentOutages quiet={problems > 0} />}
    </div>
  );
}

function RecentOutages({ quiet }: { quiet: boolean }) {
  const { entries } = useHistory();
  if (!entries) return null;
  const past = entries.filter((e) => e.endedAt !== null).slice(0, 6);
  if (!past.length && (quiet || entries.length)) return null;
  return <section><h2>Letzte Ausfälle</h2>{past.length ? <Outages entries={past} named /> : <p class="muted">Keine in den letzten 30 Tagen.</p>}</section>;
}

function AddLink({ onClose }: { onClose: () => void }) {
  const { toast } = useApp();
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const task = useTask();
  const save = (e: Event) => { e.preventDefault(); void task.run(async () => { await api('POST', '/links', { name, url }); toast('Link angelegt'); onClose(); }); };
  return (
    <Dialog title="Eigener Link" onClose={onClose}>
      <p class="muted">Für alles außerhalb von Docker und Proxmox, zum Beispiel Router, NAS oder Drucker.</p>
      <form onSubmit={save}>
        <Field label="Name"><input required maxLength={60} value={name} placeholder="z. B. Router" onInput={(e) => setName(e.currentTarget.value)} /></Field>
        <Field label="Adresse" hint="Das Dashboard prüft regelmäßig, ob sie antwortet."><input class="code" required inputMode="url" value={url} placeholder="http://192.168.1.1" onInput={(e) => setUrl(e.currentTarget.value)} /></Field>
        {task.error && <Notice kind="error">{task.error}</Notice>}
        <div class="dialog-actions"><button type="button" class="button" onClick={onClose}>Abbrechen</button><button class="button primary" disabled={task.busy}>Anlegen</button></div>
      </form>
    </Dialog>
  );
}

function Tile({ item }: { item: ItemView }) {
  const { state, openItem, toast } = useApp();
  const host = state.hosts[item.hostId];
  const t = tone(item, host);
  const cpu = t === 'ok' ? item.metrics?.cpu ?? null : null;
  const place = item.guest ? item.guest.node : item.kind === 'link' ? null : host?.name;
  const about = [place && `auf ${place}`, cpu !== null && `${percent(cpu)} CPU`].filter(Boolean).join(', ');
  const ring = <Ring icon={item.icon} cpu={cpu} />;
  const favorite = () => api('POST', '/prefs', { key: item.key, favorite: !item.favorite }).catch((err) => toast(errorText(err), 'error'));
  return (
    <article class={`tile ${t} ${item.visible ? '' : 'hidden-item'}`}>
      {item.url
        ? <a class="tile-main" href={item.url} target="_blank" rel="noopener noreferrer" title={`${item.displayName} öffnen${about && ` (${about})`}`} aria-label={`${item.displayName} öffnen`}>{ring}</a>
        : <button type="button" class="tile-main" onClick={() => openItem(item.key)} title={about || undefined} aria-label={`${item.displayName} ansehen`}>{ring}</button>}
      <button type="button" class="tile-text" data-details={item.key} onClick={() => openItem(item.key)} aria-label={`${item.displayName}: Details und Bearbeiten`} title="Details">
        <span class="tile-name">{item.displayName}</span>
        <span class={`tile-status ${t === 'ok' ? 'sr-only' : ''}`}>{statusText(item, host)}</span>
        {t === 'lost' && <span class="tile-status">Stand {clock(item.staleAt)}</span>}
      </button>
      {item.muted && <span class="muted-mark" title="Stummgeschaltet"><Glyph name="bellOff" /></span>}
      <button type="button" class={`star ${item.favorite ? 'on' : ''}`} aria-pressed={item.favorite} onClick={favorite}
        aria-label={`${item.displayName}: ${item.favorite ? 'aus Favoriten entfernen' : 'zu Favoriten'}`}><Glyph name="star" filled={item.favorite} /></button>
    </article>
  );
}
