import { useState } from 'preact/hooks';
import { api, errorText } from '../api.ts';
import { clock } from '../format.ts';
import { Dialog, Field, Notice, useApp, useTask } from '../ui/basics.tsx';

const DURATIONS: [minutes: number, label: string][] = [[30, '30 Minuten'], [60, '1 Stunde'], [120, '2 Stunden'], [240, '4 Stunden'], [480, '8 Stunden'], [1440, '24 Stunden']];

function useActive(): { hostId: number | null; name: string; until: number }[] {
  const { state } = useApp();
  return [
    ...(state.meta.maintenanceUntil ? [{ hostId: null, name: 'Alles', until: state.meta.maintenanceUntil }] : []),
    ...Object.values(state.hosts).flatMap((h) => (h.maintenanceUntil ? [{ hostId: h.id, name: h.name, until: h.maintenanceUntil }] : [])),
  ];
}

export function MaintenanceBanner() {
  const { toast } = useApp();
  const end = (hostId: number | null) => api('POST', '/maintenance', { hostId, minutes: null }).then(() => toast('Wartung beendet, Alarme sind wieder an'), (err) => toast(errorText(err), 'error'));
  return <>{useActive().map(({ hostId, name, until }) => (
    <div class="banner maintenance" role="status" key={hostId ?? 'all'}>
      <span><strong>Wartung: {name}</strong> bis {clock(until)}. So lange kommen dafür keine Meldungen.</span>
      <button type="button" class="button" onClick={() => end(hostId)}>Beenden</button>
    </div>
  ))}</>;
}

export function MaintenanceDialog({ onClose }: { onClose: () => void }) {
  const { state, toast } = useApp();
  const [target, setTarget] = useState('');
  const [minutes, setMinutes] = useState(60);
  const task = useTask();
  const submit = (e: Event) => {
    e.preventDefault();
    void task.run(async () => {
      await api('POST', '/maintenance', { hostId: target ? Number(target) : null, minutes });
      toast('Wartung läuft, Alarme pausieren');
      onClose();
    });
  };
  return (
    <Dialog title="Wartung" onClose={onClose}>
      <p class="muted">Während der Wartung kommen keine Meldungen. Danach schalten sie sich von selbst wieder ein. Was dann noch ausgefallen ist, wird gemeldet.</p>
      <form onSubmit={submit}>
        <Field label="Gilt für" hint={target ? 'Auch für alles, was auf diesem Host läuft' : undefined}>
          <select value={target} onChange={(e) => setTarget(e.currentTarget.value)}>
            <option value="">Alles</option>
            {Object.values(state.hosts).map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
          </select>
        </Field>
        <Field label="Dauer">
          <select value={minutes} onChange={(e) => setMinutes(Number(e.currentTarget.value))}>
            {DURATIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </Field>
        {task.error && <Notice kind="error">{task.error}</Notice>}
        <div class="dialog-actions">
          <button type="button" class="button" onClick={onClose}>Abbrechen</button>
          <button class="button primary" disabled={task.busy}>Wartung beginnen</button>
        </div>
      </form>
    </Dialog>
  );
}
