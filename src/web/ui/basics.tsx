import { cloneElement, createContext, type ComponentChildren, type JSX, type VNode } from 'preact';
import { useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Action, FullState, IconRef, ItemView } from '../../shared/types.ts';
import type { Tone } from '../format.ts';

export interface AppContext {
  state: FullState;
  openItem: (key: string) => void;
  askAction: (item: ItemView, action: Action) => void;
  toast: (text: string, kind?: 'ok' | 'error') => void;
}
export const Ctx = createContext<AppContext>(null!);
export const useApp = (): AppContext => useContext(Ctx);

const PATHS = {
  search: 'M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13M15.5 15.5 20 20',
  star: 'm12 4 2.5 5.1 5.5.8-4 3.9 1 5.5-5-2.6-5 2.6 1-5.5-4-3.9 5.5-.8z',
  bellOff: 'M6 16V11a6 6 0 0 1 9-5.2M18 11v5H8M10 19h4M4 4l16 16',
  play: 'M8 5.5v13l10-6.5z',
  stop: 'M7 7h10v10H7z',
  restart: 'M19 12a7 7 0 1 1-2.1-5M19 4v4h-4',
  close: 'M6 6l12 12M18 6 6 18',
  chevron: 'm9 6 6 6-6 6',
  plus: 'M12 5v14M5 12h14',
  link: 'M14 5h5v5M19 5l-9 9M17 14v5H5V7h5',
  wrench: 'M14.5 6.500a4 4 0 0 0-5 5L4 17l3 3 5.500-5.500a4 4 0 0 0 5-5L15 12l-3-3z',
  grip: 'M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01',
  up: 'm6 14 6-6 6 6',
  down: 'm6 10 6 6 6-6',
  trash: 'M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13',
  sort: 'M8 5v14M5 16l3 3 3-3M16 19V5M13 8l3-3 3 3',
  key: 'M8 11a4 4 0 1 0 0 8 4 4 0 0 0 0-8M11 12l8-8M16 7l3 3',
  logout: 'M14 5h5v14h-5M4 12h11M11 8l4 4-4 4',
} as const;
export type GlyphName = keyof typeof PATHS;

export function Glyph({ name, filled = false }: { name: GlyphName; filled?: boolean }) {
  return (
    <svg class="glyph" viewBox="0 0 24 24" aria-hidden="true" fill={filled ? 'currentColor' : 'none'} stroke="currentColor"
      stroke-width={name === 'grip' ? 3 : 1.8} stroke-linecap="round" stroke-linejoin="round"><path d={PATHS[name]} /></svg>
  );
}

/** Logo in Markenfarbe; das CSS hellt dunkle Farben so weit auf, dass sie auf Schwarz lesbar sind. */
export function ServiceIcon({ icon, size = 'm' }: { icon: IconRef; size?: 's' | 'm' | 'l' }) {
  const url = `url("/icons/${icon.value}.svg")`;
  return icon.kind === 'brand'
    ? <span class={`service-icon ${size}`} aria-hidden="true" style={{ '--brand': `#${icon.color}`, maskImage: url, WebkitMaskImage: url }} />
    : <span class={`service-icon text ${size}`} aria-hidden="true">{icon.value}</span>;
}

const Arc = ({ share, width }: { share: number | null; width: number }) => (
  <svg class="arc" viewBox="0 0 80 80" aria-hidden="true" fill="none" stroke-width={width}>
    <circle cx="40" cy="40" r={40 - width / 2} />
    {share !== null && share > 0 && <circle class="arc-fill" cx="40" cy="40" r={40 - width / 2} pathLength={100} style={{ strokeDasharray: `${Math.min(1, share) * 100} 100` }} />}
  </svg>
);

/** Logo mit der CPU-Last als Ring. Die Wurzel macht kleine Werte sichtbar: 1 % füllt ein Zehntel, 25 % die Hälfte. */
export const Ring = ({ icon, cpu = null }: { icon: IconRef; cpu?: number | null }) => (
  <span class="ring" style={icon.kind === 'brand' ? { '--brand': `#${icon.color}` } : undefined}>
    <Arc width={4} share={cpu === null ? null : Math.sqrt(Math.max(0, cpu))} /><ServiceIcon icon={icon} />
  </span>
);

export const StatusDot = ({ tone }: { tone: Tone }) => <span class={`dot ${tone}`} aria-hidden="true" />;

export function Meter({ label, value, text }: { label: string; value: number | null; text: string }) {
  const percent = value === null ? 0 : Math.round(Math.min(1, Math.max(0, value)) * 100);
  const level = percent >= 90 ? 'high' : percent >= 75 ? 'warm' : '';
  return (
    <div class={`meter ${level}`} title={`${label}: ${text}`}>
      <span class="gauge"><Arc width={7} share={value === null ? null : percent / 100} /><span class="meter-value">{value === null ? '–' : `${percent} %`}</span></span>
      <span class="meter-label">{label}</span>
      <span class="meter-text">{text.replace(/ (?=\p{Lu}?B\b)/gu, '\u00a0')}</span>
    </div>
  );
}

export function Switch({ checked, onChange, label, hint, disabled }: {
  checked: boolean; onChange: (on: boolean) => void; label: string; hint?: ComponentChildren; disabled?: boolean;
}) {
  return (
    <label class="switch">
      <input type="checkbox" role="switch" checked={checked} disabled={disabled} onChange={(e) => onChange(e.currentTarget.checked)} />
      <span class="switch-track" aria-hidden="true" />
      <span><span class="switch-label">{label}</span>{hint && <small>{hint}</small>}</span>
    </label>
  );
}

/** Ein Eingabefeld mit Beschriftung; `after` steht neben dem Feld, `hint` darunter. */
export function Field({ label, hint, after, children }: { label: string; hint?: ComponentChildren; after?: ComponentChildren; children: VNode<any> }) {
  const id = useId();
  return (
    <div class="field">
      <label for={id}>{label}</label>
      <div class="with-button">{cloneElement(children, { id, ...(hint ? { 'aria-describedby': `${id}-h` } : {}) })}{after}</div>
      {hint && <small id={`${id}-h`}>{hint}</small>}
    </div>
  );
}

export function Notice({ kind, children }: { kind: 'ok' | 'error' | 'warn' | 'info'; children: ComponentChildren }) {
  return <div class={`notice ${kind}`} role={kind === 'error' ? 'alert' : 'status'}>{children}</div>;
}

export function useMedia(query: string): boolean {
  const [on, setOn] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const list = matchMedia(query);
    const update = () => setOn(list.matches);
    update();
    list.addEventListener('change', update);
    return () => list.removeEventListener('change', update);
  }, [query]);
  return on;
}

/** `pane` zeigt den Inhalt als Spalte neben der Seite, die dabei bedienbar bleibt. */
export function Dialog({ title, onClose, children, wide, icon, pane = false }: {
  title: string; onClose: () => void; children: ComponentChildren; wide?: boolean; icon?: JSX.Element; pane?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    const el = ref.current!;
    if (pane) el.show(); else el.showModal();
    return () => el.close();
  }, [pane]);
  useEffect(() => {
    if (!pane) return;
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('dialog:modal')) close.current(); };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [pane]);
  return (
    <dialog ref={ref} class={pane ? 'pane' : wide ? 'wide' : ''} aria-label={title} onCancel={(e) => { e.preventDefault(); onClose(); }}
      onMouseDown={(e) => { if (!pane && e.target === ref.current) onClose(); }}>
      <div class="dialog-body">
        <header class="dialog-head">{icon}<h2>{title}</h2>
          <button type="button" class="icon-button" onClick={onClose} aria-label="Schließen"><Glyph name="close" /></button></header>
        {children}
      </div>
    </dialog>
  );
}

/** Führt eine Anfrage aus und merkt sich Ladezustand und Fehler. */
export function useTask(): { busy: boolean; error: string | null; run: (task: () => Promise<void>) => Promise<void>; clear: () => void } {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return {
    busy, error, clear: () => setError(null),
    async run(task) {
      setBusy(true); setError(null);
      try { await task(); } catch (err) { setError(err instanceof Error ? err.message : 'Unbekannter Fehler'); } finally { setBusy(false); }
    },
  };
}
