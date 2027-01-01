import assert from 'node:assert/strict';
import { test } from 'node:test';
import { beginStop, evaluate, finishStop, resumeWatch, type AlertEvent, type AlertNode, type AlertState } from '../src/server/alerts.ts';

const MIN = 60_000;
const timing = { delayMs: 2 * MIN, recoverMs: 30_000 };
type Status = AlertNode['status'];

/** Spielt Zeit in 10-Sekunden-Schritten ab, wie die echte Abfrage. */
class Sim {
  states = new Map<string, AlertState>();
  now = 1_000_000;
  log: string[] = [];
  nodes: Record<string, Partial<AlertNode> & { status: Status }> = {};
  run(ms: number): string[] {
    const events: AlertEvent[] = [];
    for (let t = 0; t < ms; t += 10_000) {
      this.now += 10_000;
      events.push(...evaluate(this.now, Object.entries(this.nodes).map(([key, n]) => ({ key, parent: null, muted: false, ...n })), this.states, timing));
    }
    const out = events.filter((e) => e.type !== 'end' && e.notify).map((e) => `${e.type}:${e.key}`);
    this.log.push(...out);
    return out;
  }
}
const tree = (sim: Sim) => {
  sim.nodes = { pve: { status: 'ok' }, lxc: { status: 'ok', parent: 'pve' }, docker: { status: 'ok', parent: 'lxc' }, app: { status: 'ok', parent: 'docker' }, web: { status: 'ok', parent: 'docker' } };
  sim.run(20_000);
};

test('Meldung erst nach 2 Minuten, genau einmal, dann Entwarnung', () => {
  const sim = new Sim(); tree(sim);
  sim.nodes.app!.status = 'down';
  assert.deepEqual(sim.run(110_000), []);
  assert.deepEqual(sim.run(30_000), ['down:app']);
  assert.deepEqual(sim.run(60 * MIN), []);
  sim.nodes.app!.status = 'ok';
  assert.deepEqual(sim.run(MIN), ['up:app']);
  assert.deepEqual(sim.run(10 * MIN), []);
});

test('Kurzer Aussetzer meldet nichts', () => {
  const sim = new Sim(); tree(sim);
  sim.nodes.app!.status = 'down'; sim.run(100_000);
  sim.nodes.app!.status = 'ok'; sim.run(5 * MIN);
  assert.deepEqual(sim.log, []);
});

test('Absturzschleife wird trotz kurzer Läufe gemeldet, ohne Dauerfeuer', () => {
  const sim = new Sim(); tree(sim);
  for (let i = 0; i < 20; i++) {
    sim.nodes.app!.status = 'down'; sim.run(30_000);
    sim.nodes.app!.status = 'ok'; sim.run(10_000);
  }
  assert.deepEqual(sim.log, ['down:app']);
});

test('Hostausfall: eine Meldung statt einer pro Container', () => {
  const sim = new Sim(); tree(sim);
  sim.nodes.docker!.status = 'down'; sim.nodes.app!.status = 'unknown'; sim.nodes.web!.status = 'unknown';
  assert.deepEqual(sim.run(5 * MIN), ['down:docker']);
  for (const key of ['docker', 'app', 'web']) sim.nodes[key]!.status = 'ok';
  assert.deepEqual(sim.run(5 * MIN), ['up:docker']);
});

test('Proxmox-Ausfall reißt Docker-Hosts mit: nur der Proxmox-Host meldet sich', () => {
  const sim = new Sim(); tree(sim);
  // Docker-Host fällt eine Abfrage früher auf als der Proxmox-Host.
  sim.nodes.docker!.status = 'down'; sim.nodes.app!.status = sim.nodes.web!.status = 'unknown'; sim.run(10_000);
  sim.nodes.pve!.status = 'down'; sim.nodes.lxc!.status = 'unknown';
  assert.deepEqual(sim.run(10 * MIN), ['down:pve']);
  sim.nodes.pve!.status = sim.nodes.lxc!.status = 'ok';
  // Docker braucht nach dem Hochfahren noch etwas länger.
  sim.run(MIN);
  sim.nodes.docker!.status = sim.nodes.app!.status = sim.nodes.web!.status = 'ok';
  sim.run(5 * MIN);
  assert.deepEqual(sim.log, ['down:pve', 'up:pve']);
});

test('Selbst gestoppt: kein Alarm, auch nicht für den Docker-Host im gestoppten LXC', () => {
  const sim = new Sim(); tree(sim);
  const s = sim.states.get('lxc')!;
  beginStop(s); sim.run(30_000); // fährt noch herunter und läuft dabei
  finishStop(s, sim.now);
  sim.run(10_000); // Proxmox meldet noch kurz "running"
  sim.nodes.lxc!.status = 'down'; sim.nodes.docker!.status = 'down'; sim.nodes.app!.status = sim.nodes.web!.status = 'unknown';
  assert.deepEqual(sim.run(60 * MIN), []);
  for (const n of Object.values(sim.nodes)) n.status = 'ok';
  sim.run(5 * MIN);
  assert.deepEqual(sim.log, []);
  // Danach wird wieder normal überwacht.
  sim.nodes.lxc!.status = 'down';
  assert.deepEqual(sim.run(5 * MIN), ['down:lxc']);
});

test('Gescheiterter Neustart über das Dashboard wird gemeldet', () => {
  const sim = new Sim(); tree(sim);
  resumeWatch(sim.states.get('app')!);
  sim.nodes.app!.status = 'down';
  assert.deepEqual(sim.run(5 * MIN), ['down:app']);
});

test('Stumm: keine Meldung; nach dem Einschalten schon', () => {
  const sim = new Sim(); tree(sim);
  Object.assign(sim.nodes.app!, { status: 'down', muted: true });
  assert.deepEqual(sim.run(10 * MIN), []);
  sim.nodes.app!.muted = false;
  assert.deepEqual(sim.run(10_000), ['down:app']);
});

test('Nie gelaufene und einmalige Container alarmieren nicht', () => {
  const sim = new Sim();
  sim.nodes = { alt: { status: 'down' }, job: { status: 'ok', exempt: true } };
  sim.run(10 * MIN);
  sim.nodes.job!.status = 'down'; sim.run(10 * MIN);
  assert.deepEqual(sim.log, []);
});

test('Gelöscht ist kein Ausfall; nach gemeldetem Ausfall neu erstellt gibt es Entwarnung', () => {
  const sim = new Sim(); tree(sim);
  const { web: _, ...rest } = sim.nodes;
  sim.nodes = rest;
  assert.deepEqual(sim.run(10 * MIN), []);
  sim.nodes.app!.status = 'down'; sim.run(3 * MIN);
  const app = sim.nodes.app!;
  delete sim.nodes.app; sim.run(20_000);
  sim.nodes.app = { ...app, status: 'ok' }; sim.run(2 * MIN);
  assert.deepEqual(sim.log, ['down:app', 'up:app']);
});

test('Neu erstellter Container, der nicht hochkommt, wird gemeldet', () => {
  const sim = new Sim(); tree(sim);
  const app = sim.nodes.app!;
  delete sim.nodes.app; sim.run(10_000);
  sim.nodes.app = { ...app, status: 'down' };
  assert.deepEqual(sim.run(5 * MIN), ['down:app']);
});

test('Healthcheck in Startphase ist weder Ausfall noch Entwarnung', () => {
  const sim = new Sim(); tree(sim);
  sim.nodes.app!.status = 'starting';
  assert.deepEqual(sim.run(10 * MIN), []);
  sim.nodes.app!.status = 'down'; sim.run(3 * MIN);
  sim.nodes.app!.status = 'starting'; sim.run(3 * MIN);
  assert.deepEqual(sim.log, ['down:app']);
});
