import { useEffect, useState } from 'preact/hooks';
import type { HistoryEntry } from '../../shared/types.ts';
import { api } from '../api.ts';
import { clock, count, span } from '../format.ts';
import { Notice, ServiceIcon, StatusDot, useApp } from '../ui/basics.tsx';

const dayOf = (ms: number): string => {
  const date = new Date(ms);
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return 'Heute';
  if (date.toDateString() === yesterday.toDateString()) return 'Gestern';
  return date.toLocaleDateString('de-DE', { weekday: 'long', day: 'numeric', month: 'long' });
};
const time = (ms: number): string => new Date(ms).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });

const keyOf = (e: HistoryEntry): string => e.key.replace(/#.*$/, '');

/** Lädt den Verlauf und hält ihn aktuell. */
export function useHistory(): { entries: HistoryEntry[] | null; failed: boolean } {
  const { state } = useApp();
  const [entries, setEntries] = useState<HistoryEntry[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    api<HistoryEntry[]>('GET', '/history').then((list) => { if (current) { setEntries(list); setFailed(false); } }, () => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [state.meta.historyRevision]);
  return { entries, failed };
}

/** Kurze Liste vergangener Ausfälle mit ihrer Dauer */
export function Outages({ entries, named = false }: { entries: HistoryEntry[]; named?: boolean }) {
  return (
    <ul class="outages">{entries.map((e) => (
      <li key={e.id} title={e.cause}><span>{named && <strong>{e.title}</strong>}{clock(e.startedAt)}</span><span>{e.endedAt === null ? 'dauert an' : span(e.endedAt - e.startedAt)}</span></li>
    ))}</ul>
  );
}

export function ItemOutages({ item }: { item: string }) {
  const own = useHistory().entries?.filter((e) => keyOf(e) === item && e.endedAt !== null).slice(0, 4) ?? [];
  return own.length ? <section><h3>Frühere Ausfälle</h3><Outages entries={own} /></section> : null;
}

export function History() {
  const { entries, failed } = useHistory();
  const open = entries?.filter((e) => e.endedAt === null) ?? [];
  const past = entries?.filter((e) => e.endedAt !== null) ?? [];
  const days = [...new Set(past.map((e) => dayOf(e.startedAt)))];
  return (
    <>
      <header class="page-head"><div><h1>Verlauf</h1><p class="muted">Ausfälle der letzten 30 Tage{entries && entries.length > 0 && `: ${count(entries.length, 'Eintrag', 'Einträge')}`}</p></div></header>
      {failed && <Notice kind="error">Der Verlauf konnte nicht geladen werden.</Notice>}
      {entries?.length === 0 && <p class="muted">Noch keine Ausfälle.</p>}
      {open.length > 0 && <section><h2>Dauert an</h2><ul class="history">{open.map((e) => <Entry key={e.id} entry={e} />)}</ul></section>}
      {days.map((day) => (
        <section key={day}><h2>{day}</h2><ul class="history">{past.filter((e) => dayOf(e.startedAt) === day).map((e) => <Entry key={e.id} entry={e} />)}</ul></section>
      ))}
    </>
  );
}

function Entry({ entry: e }: { entry: HistoryEntry }) {
  const { state, openItem } = useApp();
  const key = keyOf(e);
  const item = state.items[key];
  return (
    <li class={e.endedAt === null ? 'open' : ''}>
      {item ? <ServiceIcon icon={item.icon} size="s" /> : <span class="history-mark"><StatusDot tone={e.endedAt === null ? 'problem' : 'off'} /></span>}
      <div>
        {item ? <button type="button" class="name-button" onClick={() => openItem(key)}>{e.title}</button> : <strong>{e.title}</strong>}
        <small>{e.kind}{e.host && ` auf ${e.host}`}: {e.cause}</small>
      </div>
      <div class="history-time">
        <span>{e.endedAt === null ? `seit ${clock(e.startedAt)}` : `${time(e.startedAt)} bis ${dayOf(e.endedAt) === dayOf(e.startedAt) ? '' : `${dayOf(e.endedAt)} `}${time(e.endedAt)} Uhr`}</span>
        <small>{[e.endedAt !== null && span(e.endedAt - e.startedAt), e.endReason, e.silent && `keine Meldung (${e.silent})`].filter(Boolean).join(', ')}</small>
      </div>
    </li>
  );
}
