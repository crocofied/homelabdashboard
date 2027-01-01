import { useEffect, useRef, useState } from 'preact/hooks';
import type { GroupView, ItemView } from '../../shared/types.ts';
import { api, errorText } from '../api.ts';
import { sectionsOf, servicesOf, type SectionId } from '../sections.ts';
import { Glyph, Ring, useApp } from '../ui/basics.tsx';

interface Place { id: SectionId; keys: string[] }
const attr = (id: SectionId): string => String(id);
/** In diesem Abstand zum Rand scrollt die Seite beim Ziehen mit. */
const EDGE = 90;

function moved(places: Place[], key: string, target: SectionId, index: number): Place[] {
  return places.map((p) => {
    const keys = p.keys.filter((k) => k !== key);
    if (p.id === target) keys.splice(index, 0, key);
    return { ...p, keys };
  });
}

/** Kacheln per Ziehen (Maus und Touch) oder Pfeiltasten sortieren, Gruppen verwalten. */
export function Arrange({ onDone, onAddLink }: { onDone: () => void; onAddLink: () => void }) {
  const { state, toast } = useApp();
  const sections = sectionsOf(state, servicesOf(state).filter((i) => i.visible));
  const live: Place[] = sections.map((s) => ({ id: s.id, keys: s.items.map((i) => i.key) }));
  // Während des Ziehens und bis der Server bestätigt hat, gilt der Entwurf statt des Live-Stands.
  const [draft, setDraft] = useState<Place[] | null>(null);
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [said, setSaid] = useState('');
  const [, setConfirmed] = useState(0);
  const latest = useRef({ places: live, draft });
  latest.current = { places: draft ?? live, draft };
  const refocus = useRef<string | null>(null);
  const cleanup = useRef<(() => void) | null>(null);
  useEffect(() => () => cleanup.current?.(), []);
  useEffect(() => {
    // Beim Umsortieren verliert der Griff den Fokus. Zurückholen, solange nichts anderes ihn hat.
    if (!refocus.current || document.activeElement !== document.body) return;
    document.querySelector<HTMLElement>(`[data-key="${CSS.escape(refocus.current)}"] .handle`)?.focus();
  });
  useEffect(() => {
    const forget = () => { refocus.current = null; };
    window.addEventListener('pointerdown', forget);
    return () => window.removeEventListener('pointerdown', forget);
  }, []);
  // Erst zum Live-Stand wechseln, wenn er den Entwurf enthält, sonst spränge die Kachel kurz zurück.
  const saved = useRef<{ places: Place[]; target: Place } | null>(null);
  useEffect(() => {
    const done = saved.current;
    if (!done || done.places !== draft) return;
    const now = live.find((p) => p.id === done.target.id);
    if (now?.keys.join() === done.target.keys.join()) { saved.current = null; setDraft(null); }
  });

  const save = async (places: Place[], key: string) => {
    const place = places.find((p) => p.keys.includes(key))!;
    setDraft(places);
    const settle = () => { if (latest.current.draft === places) setDraft(null); };
    try {
      await api('POST', '/layout', { section: place.id, keys: place.keys });
      saved.current = { places, target: place };
      setTimeout(settle, 3_000);
      setConfirmed((n) => n + 1);
    } catch (err) {
      settle();
      toast(errorText(err), 'error');
    }
  };

  const startDrag = (e: PointerEvent, key: string) => {
    const onHandle = (e.target as Element).closest('.handle') !== null;
    // Auf dem Handy zieht nur der Griff, sonst ließe sich die Seite nicht mehr scrollen.
    if (e.button !== 0 || (e.pointerType !== 'mouse' && !onHandle) || cleanup.current) return;
    if (!onHandle) e.preventDefault();
    const before = latest.current.places;
    let places = before;
    let [x, y] = [e.clientX, e.clientY];
    setDragKey(key);
    setDraft(places);

    const place = () => {
      const over = document.elementFromPoint(x, y);
      const section = over?.closest<HTMLElement>('[data-section]');
      if (!section) return;
      const target = places.find((p) => attr(p.id) === section.dataset.section);
      if (!target) return;
      const hovered = over!.closest<HTMLElement>('[data-key]')?.dataset.key;
      if (hovered === key || (!hovered && target.keys.includes(key))) return;
      places = moved(places, key, target.id, hovered ? target.keys.indexOf(hovered) : target.keys.length);
      setDraft(places);
    };
    const move = (ev: PointerEvent) => { if (ev.pointerId === e.pointerId) { x = ev.clientX; y = ev.clientY; place(); } };
    const scroll = setInterval(() => {
      const by = y < EDGE ? -14 : y > innerHeight - EDGE ? 14 : 0;
      if (by) { window.scrollBy(0, by); place(); }
    }, 16);
    const finish = () => {
      clearInterval(scroll);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', drop);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', escape);
      cleanup.current = null;
      setDragKey(null);
    };
    const drop = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      finish();
      if (places === before) setDraft(null); else void save(places, key);
    };
    const cancel = () => { finish(); setDraft(null); };
    const escape = (ev: KeyboardEvent) => { if (ev.key === 'Escape') cancel(); };
    cleanup.current = finish;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', drop);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', escape);
  };

  const byKeyboard = (e: KeyboardEvent, item: ItemView) => {
    const step = e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : 0;
    if (!step || cleanup.current) return;
    e.preventDefault();
    const { places } = latest.current;
    const at = places.findIndex((p) => p.keys.includes(item.key));
    const index = places[at]!.keys.indexOf(item.key) + step;
    const inside = index >= 0 && index < places[at]!.keys.length;
    const target = inside ? places[at]! : places[at + step];
    if (!target) return;
    const next = moved(places, item.key, target.id, inside ? index : step > 0 ? 0 : target.keys.length);
    refocus.current = item.key;
    const now = next.find((p) => p.id === target.id)!;
    setSaid(`${item.displayName}: ${sections.find((s) => s.id === target.id)?.title}, Platz ${now.keys.indexOf(item.key) + 1} von ${now.keys.length}`);
    void save(next, item.key);
  };

  return (
    <>
      <header class="page-head">
        <div><h1>Anordnen</h1><p class="muted">Dienste ziehen oder am Griff mit den Pfeiltasten verschieben.</p></div>
        <button type="button" class="button primary" onClick={onDone}>Fertig</button>
      </header>
      {(draft ?? live).map((place) => {
        const section = sections.find((s) => s.id === place.id);
        if (!section) return null;
        const items = place.keys.flatMap((key) => state.items[key] ?? []);
        return (
          <section key={attr(place.id)} data-section={attr(place.id)} class="drop-zone" aria-label={section.title}>
            {typeof place.id === 'number' ? <GroupHead key={place.id} group={state.groups[place.id]!} /> : <h2>{section.title}</h2>}
            <div class="tiles">
              {items.map((item) => (
                <div key={item.key} data-key={item.key} class={`tile sortable ${dragKey === item.key ? 'dragging' : ''}`} onPointerDown={(e) => startDrag(e, item.key)}>
                  <Ring icon={item.icon} /><span class="tile-text"><span class="tile-name">{item.displayName}</span></span>
                  <button type="button" class="handle" aria-label={`${item.displayName} verschieben`} onKeyDown={(e) => byKeyboard(e, item)}><Glyph name="grip" /></button>
                </div>
              ))}
              {!items.length && <p class="drop-hint">Hierher ziehen</p>}
            </div>
          </section>
        );
      })}
      <AddGroup />
      <button type="button" class="button quiet" onClick={onAddLink}><Glyph name="plus" />Eigenen Link hinzufügen</button>
      <p class="sr-only" aria-live="polite">{said}</p>
    </>
  );
}

function GroupHead({ group }: { group: GroupView }) {
  const { state, toast } = useApp();
  const [name, setName] = useState(group.name);
  const ids = Object.values(state.groups).sort((a, b) => a.position - b.position || a.id - b.id).map((g) => g.id);
  const at = ids.indexOf(group.id);
  const fail = (err: unknown) => toast(errorText(err), 'error');
  const rename = () => {
    if (name.trim() === group.name) return setName(group.name);
    api('PUT', `/groups/${group.id}`, { name }).then(() => setName(name.trim()), (err) => { setName(group.name); fail(err); });
  };
  const shift = (by: number) => {
    const next = ids.filter((id) => id !== group.id);
    next.splice(at + by, 0, group.id);
    api('PUT', '/groups/order', { ids: next }).catch(fail);
  };
  return (
    <div class="group-head">
      <input aria-label={`Name der Gruppe ${group.name}`} value={name} maxLength={60} onInput={(e) => setName(e.currentTarget.value)} onBlur={rename}
        onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
      <button type="button" class="icon-button" disabled={at === 0} onClick={() => shift(-1)} aria-label={`Gruppe ${group.name} nach oben`}><Glyph name="up" /></button>
      <button type="button" class="icon-button" disabled={at === ids.length - 1} onClick={() => shift(1)} aria-label={`Gruppe ${group.name} nach unten`}><Glyph name="down" /></button>
      <button type="button" class="icon-button" aria-label={`Gruppe ${group.name} löschen`}
        onClick={() => api('DELETE', `/groups/${group.id}`, {}).then(() => toast(`Gruppe ${group.name} gelöscht, ihre Dienste bleiben erhalten`), fail)}><Glyph name="trash" /></button>
    </div>
  );
}

function AddGroup() {
  const { toast } = useApp();
  const [name, setName] = useState('');
  const add = (e: Event) => {
    e.preventDefault();
    api('POST', '/groups', { name }).then(() => setName(''), (err) => toast(errorText(err), 'error'));
  };
  return (
    <form class="add-group" onSubmit={add}>
      <input aria-label="Name der neuen Gruppe" placeholder="Neue Gruppe, z. B. Medien" value={name} maxLength={60} onInput={(e) => setName(e.currentTarget.value)} />
      <button class="button" disabled={!name.trim()}><Glyph name="plus" />Gruppe</button>
    </form>
  );
}
