import type { Action, ItemView } from '../../shared/types.ts';
import { kindLabel } from '../format.ts';
import { Dialog, Glyph, useApp, type GlyphName } from './basics.tsx';

export const ACTIONS: Record<Action, { label: string; glyph: GlyphName; doing: string; done: string }> = {
  start: { label: 'Starten', glyph: 'play', doing: 'wird gestartet', done: 'gestartet' },
  stop: { label: 'Stoppen', glyph: 'stop', doing: 'wird gestoppt', done: 'gestoppt' },
  restart: { label: 'Neu starten', glyph: 'restart', doing: 'wird neu gestartet', done: 'neu gestartet' },
};

const HALTED = new Set(['stopped', 'exited', 'created', 'dead']);

export function ActionButtons({ item, compact = false }: { item: ItemView; compact?: boolean }) {
  const { state, askAction } = useApp();
  const host = state.hosts[item.hostId];
  if (!host?.actionsEnabled || item.protectedReason) return null;
  const job = Object.values(state.jobs).find((j) => j.key === item.key && j.status === 'running');
  if (job) return <span class="job" role="status"><span class="spinner" />{ACTIONS[job.action].doing} …</span>;
  const available: Action[] = HALTED.has(item.state) ? ['start'] : ['restart', 'stop'];
  const disabled = host.status !== 'ok' || item.status === 'unknown';
  return (
    <div class={compact ? 'actions compact' : 'actions'}>
      {available.map((action) => (
        <button type="button" key={action} class={compact ? 'icon-button' : 'button'} disabled={disabled} onClick={() => askAction(item, action)}
          title={ACTIONS[action].label} aria-label={`${item.displayName}: ${ACTIONS[action].label}`}>
          <Glyph name={ACTIONS[action].glyph} />{!compact && ACTIONS[action].label}
        </button>
      ))}
    </div>
  );
}

export function ConfirmAction({ item, action, onConfirm, onClose }: { item: ItemView; action: Action; onConfirm: () => void; onClose: () => void }) {
  const { state } = useApp();
  const { label } = ACTIONS[action];
  const dockerHosts = Object.values(state.hosts).filter((h) => h.parentKey === item.key);
  const containers = Object.values(state.items).filter((i) => i.container && dockerHosts.some((h) => h.id === i.hostId));
  return (
    <Dialog title={`${item.displayName} ${label.toLowerCase()}?`} onClose={onClose}>
      <p>{kindLabel(item)} <strong>{item.name}</strong> auf {state.hosts[item.hostId]?.name}.
        {action === 'stop' && ' Dafür bekommst du keinen Alarm, bis es wieder läuft.'}</p>
      {action !== 'start' && containers.length > 0 && (
        <p class="warn-text">Darauf laufen {containers.length} Container: {containers.slice(0, 6).map((c) => c.displayName).join(', ')}{containers.length > 6 ? ' …' : ''}. Sie sind dann ebenfalls weg.</p>
      )}
      {action !== 'start' && item.guest && <p class="muted">Fährt geordnet herunter. Nach 2 Minuten ohne Reaktion {action === 'stop' ? 'wird hart ausgeschaltet' : 'bricht Proxmox den Neustart ab'}.</p>}
      <div class="dialog-actions">
        <button type="button" class="button" onClick={onClose}>Abbrechen</button>
        <button type="button" class={action === 'stop' ? 'button danger' : 'button primary'} onClick={onConfirm}>{label}</button>
      </div>
    </Dialog>
  );
}
