import type { ItemStatus } from '../shared/types.ts';

export interface AlertNode {
  key: string;
  parent: string | null;
  status: ItemStatus;
  /** Stumm oder in Wartung: kommt in den Verlauf, aber ohne Nachricht */
  muted: boolean;
  /** Nie alarmieren, z. B. einmalige "docker compose run"-Container */
  exempt?: boolean;
  /** Auch melden, wenn es nie in Ordnung war, z. B. ein voller Speicher */
  always?: boolean;
}

export interface AlertState {
  /** Lief schon einmal – nur dann ist ein Stillstand ein Ausfall */
  expected: boolean;
  downSince: number | null;
  upSince: number | null;
  /** Im Verlauf eingetragen */
  loggedAt: number | null;
  /** Nachricht ausgelöst */
  notifiedAt: number | null;
  /** pending: Stop läuft noch, done: Stop abgeschlossen */
  selfStopped: 'no' | 'pending' | 'done';
  selfStoppedAt: number;
  sawDown: boolean;
  goneAt: number | null;
}

/** down/up: Ausfall und Entwarnung. end: Der Ausfall endet ohne Entwarnung. */
export type AlertEvent =
  | { key: string; type: 'down' | 'up'; since: number; until: number; notify: boolean; log: boolean }
  | { key: string; type: 'end'; until: number; reason: 'stopped' | 'gone' };
export interface AlertTiming { delayMs: number; recoverMs: number }

/** Proxmox meldet nach einem Stop noch einige Sekunden den alten Zustand. */
const STALE_RUNNING_MS = 60_000;
/** So lange darf eine Neuerstellung dauern, bis der Ausfall im Verlauf als beendet gilt. */
const GONE_AFTER_MS = 10 * 60_000;
const FORGET_AFTER_MS = 30 * 24 * 3600_000;

export const newAlertState = (): AlertState => ({
  expected: false, downSince: null, upSince: null, loggedAt: null, notifiedAt: null, selfStopped: 'no', selfStoppedAt: 0, sawDown: false, goneAt: null,
});

/**
 * Wertet den aktuellen Stand aus und verändert `states`.
 * `nodes` muss Eltern vor Kindern enthalten.
 */
export function evaluate(now: number, nodes: AlertNode[], states: Map<string, AlertState>, timing: AlertTiming): AlertEvent[] {
  const events: AlertEvent[] = [];
  const byKey = new Map(nodes.map((n) => [n.key, n]));

  for (const node of nodes) {
    let s = states.get(node.key);
    if (!s) states.set(node.key, s = newAlertState());
    s.goneAt = null;
    if (node.exempt) continue;

    if (node.status === 'ok') {
      if (s.selfStopped === 'done' && (s.sawDown || now - s.selfStoppedAt > STALE_RUNNING_MS)) s.selfStopped = 'no';
      if (s.selfStopped === 'no') s.expected = true;
      if (s.downSince !== null && s.selfStopped === 'no') {
        // Erst nach stabilem Lauf entwarnen, sonst setzt eine Absturzschleife den Timer ständig zurück.
        s.upSince ??= now;
        if (now - s.upSince >= timing.recoverMs) {
          if (s.loggedAt !== null || s.notifiedAt !== null) {
            events.push({
              key: node.key, type: 'up', since: s.downSince, until: s.upSince, log: s.loggedAt !== null, notify: s.notifiedAt !== null && !node.muted,
            });
          }
          s.downSince = s.upSince = s.loggedAt = s.notifiedAt = null;
        }
      }
      continue;
    }

    s.upSince = null;
    const isOpen = s.loggedAt !== null || s.notifiedAt !== null;
    if (node.status === 'starting') continue;
    if (node.status === 'unknown') {
      if (!isOpen) s.downSince = null;
      continue;
    }

    // Ab hier: down
    if (s.selfStopped !== 'no') {
      s.sawDown = true;
      if (s.loggedAt !== null) events.push({ key: node.key, type: 'end', until: now, reason: 'stopped' });
      s.downSince = s.loggedAt = s.notifiedAt = null;
      continue;
    }
    if (!s.expected && !node.always) continue;

    const parent = node.parent ? byKey.get(node.parent) : undefined;
    const parentAffected = parent !== undefined && (parent.status !== 'ok' || states.get(parent.key)?.downSince != null);
    if (parentAffected) {
      // Die Ursache liegt darüber: Nur der Host bzw. LXC/VM meldet sich.
      if (!isOpen) s.downSince = null;
      continue;
    }
    s.downSince ??= now;
    if (now - s.downSince < timing.delayMs) continue;
    const log = s.loggedAt === null;
    const notify = s.notifiedAt === null && !node.muted;
    if (!log && !notify) continue;
    s.loggedAt ??= now;
    if (notify) s.notifiedAt = now;
    events.push({ key: node.key, type: 'down', since: s.downSince, until: now, log, notify });
  }

  for (const [key, s] of states) {
    if (byKey.has(key)) continue;
    // Gelöscht ist kein Ausfall. Der Zustand bleibt aber erhalten, falls der Container gerade neu erstellt wird.
    s.goneAt ??= now;
    s.upSince = null;
    if (s.loggedAt !== null && now - s.goneAt > GONE_AFTER_MS) {
      events.push({ key, type: 'end', until: s.goneAt, reason: 'gone' });
      s.loggedAt = null;
    }
    if (s.loggedAt === null && s.notifiedAt === null) s.downSince = null;
    if (now - s.goneAt > FORGET_AFTER_MS) states.delete(key);
  }
  return events;
}

export function beginStop(s: AlertState): void {
  s.selfStopped = 'pending';
  s.sawDown = false;
  s.expected = false;
}
export function finishStop(s: AlertState, now: number): void {
  s.selfStopped = 'done';
  s.selfStoppedAt = now;
  s.upSince = null;
}
/** Start/Neustart über das Dashboard oder fehlgeschlagener Stop: wieder normal überwachen. */
export function resumeWatch(s: AlertState): void {
  s.selfStopped = 'no';
  s.expected = true;
}
