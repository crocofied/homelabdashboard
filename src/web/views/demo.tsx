import { useEffect, useState } from 'preact/hooks';
import { api, errorText } from '../api.ts';
import { clock } from '../format.ts';
import { Dialog, Switch, useApp } from '../ui/basics.tsx';

interface Controls {
  switches: { id: string; label: string; active: boolean }[];
  actions: { id: string; label: string }[];
  messages: { at: number; title: string; message: string }[];
  lastPing: number | null;
  hint: { address: string };
}

export function DemoPanel({ onClose }: { onClose: () => void }) {
  const { state, toast } = useApp();
  const [controls, setControls] = useState<Controls | null>(null);
  useEffect(() => {
    const load = () => api<Controls>('GET', '/demo').then(setControls, () => {});
    void load();
    const timer = setInterval(load, 2_000);
    return () => clearInterval(timer);
  }, []);
  const trigger = (id: string) => api<Controls>('POST', '/demo', { id }).then(setControls, (err) => toast(errorText(err), 'error'));
  return (
    <Dialog title="Demo-Steuerung" onClose={onClose}>
      <p class="muted">Löse Ausfälle im simulierten Homelab aus. Meldungen kommen hier schon nach {state.meta.alertDelaySeconds} Sekunden.</p>
      {controls && <>
        <div class="switches">{controls.switches.map((s) => <Switch key={s.id} label={s.label} checked={s.active} onChange={() => trigger(s.id)} />)}</div>
        <div class="row">{controls.actions.map((a) => <button type="button" class="button" key={a.id} onClick={() => trigger(a.id)}>{a.label}</button>)}</div>
        <p class="muted">Noch nicht eingetragen: Docker-Host <span class="code">{controls.hint.address}</span>. Damit kannst du das Hinzufügen ausprobieren.</p>
        <p class="muted">Letztes Lebenszeichen an den simulierten Totmannschalter: {controls.lastPing ? new Date(controls.lastPing).toLocaleTimeString('de-DE') : 'noch keins'}</p>
        <h3>Empfangene ntfy-Nachrichten</h3>
        {!controls.messages.length && <p class="muted">Noch keine.</p>}
        <ul class="messages">{controls.messages.map((m, i) => <li key={`${m.at}-${i}`}><strong>{m.title}</strong><small>{clock(m.at)}</small><p>{m.message}</p></li>)}</ul>
      </>}
    </Dialog>
  );
}
