import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import type { HostView, ItemView } from '../../shared/types.ts';
import { byName, bytes, clock, count, percent, statusText, tone, uptime } from '../format.ts';
import { ActionButtons } from '../ui/actions.tsx';
import { Glyph, Meter, ServiceIcon, StatusDot, useApp } from '../ui/basics.tsx';
import { MaintenanceDialog } from './maintenance.tsx';

function readClosed(): string[] {
  try { return JSON.parse(localStorage.getItem('zugeklappt') ?? '[]') as string[]; } catch { return []; }
}

export function Infrastructure() {
  const { state } = useApp();
  const [closed, setClosed] = useState(readClosed);
  const toggle = (key: string) => {
    const next = closed.includes(key) ? closed.filter((k) => k !== key) : [...closed, key];
    setClosed(next);
    try { localStorage.setItem('zugeklappt', JSON.stringify(next)); } catch { /* dann eben nur für diesen Besuch */ }
  };
  const [maintenance, setMaintenance] = useState(false);
  const fold = { isOpen: (key: string) => !closed.includes(key), toggle };

  const hosts = Object.values(state.hosts);
  const proxmox = hosts.filter((h) => h.type === 'proxmox');
  const standalone = hosts.filter((h) => h.type === 'docker' && !h.parentKey);
  return (
    <>
      <header class="page-head"><div><h1>Infrastruktur</h1><p class="muted">Node, darauf LXCs und VMs, darin Container</p></div>
        {hosts.length > 0 && <button type="button" class="button" onClick={() => setMaintenance(true)}><Glyph name="wrench" />Wartung</button>}</header>
      {maintenance && <MaintenanceDialog onClose={() => setMaintenance(false)} />}
      {!hosts.length && <p>Noch keine Hosts. <a href="#/einstellungen">Ersten Host eintragen</a></p>}
      {proxmox.map((h) => <ProxmoxHost key={h.id} host={h} fold={fold} />)}
      {standalone.length > 0 && proxmox.length > 0 && <h2>Außerhalb von Proxmox</h2>}
      {standalone.map((h) => <section class="machine" key={h.id}><DockerHost host={h} fold={fold} /></section>)}
    </>
  );
}

interface Fold { isOpen: (key: string) => boolean; toggle: (key: string) => void }

function HostState({ host }: { host: HostView }) {
  return <>{host.maintenanceUntil && <span class="host-state busy">Wartung bis {clock(host.maintenanceUntil)}</span>}<Connection host={host} /></>;
}

function Connection({ host }: { host: HostView }) {
  if (host.status === 'ok') return null;
  if (host.status === 'connecting') return <span class="host-state busy"><StatusDot tone="busy" />Verbinde …</span>;
  return <span class="host-state lost"><StatusDot tone="lost" /><span><strong>Nicht erreichbar</strong> {host.error}. Letzte Daten: {clock(host.lastDataAt)}</span></span>;
}

function Toggle({ id, fold, label }: { id: string; fold: Fold; label: string }) {
  const open = fold.isOpen(id);
  return <button type="button" class={`icon-button fold ${open ? 'open' : ''}`} aria-expanded={open} aria-label={`${label} ${open ? 'zuklappen' : 'aufklappen'}`} onClick={() => fold.toggle(id)}><Glyph name="chevron" /></button>;
}

function ProxmoxHost({ host, fold }: { host: HostView; fold: Fold }) {
  const { state } = useApp();
  const items = Object.values(state.items).filter((i) => i.hostId === host.id);
  const nodes = items.filter((i) => i.kind === 'node').sort(byName);
  const shared = items.filter((i) => i.storage?.shared).sort(byName);
  return (
    <section class="cluster">
      <div class="cluster-head"><h2>{host.name}</h2>
        <span class="muted">{host.clusterName ? `Cluster ${host.clusterName}` : 'Proxmox'}{host.version && `, Version ${host.version}`}</span><HostState host={host} /></div>
      {!nodes.length && <p class="muted">{host.status === 'connecting' ? 'Daten werden geladen …' : 'Noch keine Daten empfangen.'}</p>}
      {nodes.map((node) => (
        <div class="machine" key={node.key}>
          <Row item={node} fold={fold} level="node" />
          {fold.isOpen(node.key) && <div class="children">
            <DockerOn parent={node} fold={fold} />
            {items.filter((i) => i.guest?.node === node.name).sort((a, b) => a.guest!.vmid - b.guest!.vmid).map((guest) => <Guest key={guest.key} item={guest} fold={fold} />)}
            <Storages items={items.filter((i) => i.storage && !i.storage.shared && i.storage.node === node.name).sort(byName)} />
          </div>}
        </div>
      ))}
      {shared.length > 0 && <div class="machine"><Storages items={shared} title="Gemeinsamer Speicher" /></div>}
    </section>
  );
}

function Storages({ items, title = 'Speicher' }: { items: ItemView[]; title?: string }) {
  const { state } = useApp();
  if (!items.length) return null;
  return (
    <div class="storages">
      <span class="project-name">{title}</span>
      <div>{items.map((i) => {
        const t = tone(i, state.hosts[i.hostId]);
        const m = i.metrics;
        return (
          <div class={`storage ${t}`} key={i.key}>
            <div><NameButton item={i} /><small>{i.storage!.type}{t !== 'ok' && `, ${statusText(i, state.hosts[i.hostId])}`}{i.muted && ', stumm'}</small></div>
            <Meter label="Belegt" value={m?.disk != null && m.maxDisk ? m.disk / m.maxDisk : null} text={`${bytes(m?.disk ?? null)} / ${bytes(m?.maxDisk ?? null)}`} />
          </div>
        );
      })}</div>
    </div>
  );
}

function Guest({ item, fold }: { item: ItemView; fold: Fold }) {
  const { state } = useApp();
  const hasDocker = Object.values(state.hosts).some((h) => h.parentKey === item.key);
  return (
    <div class="guest">
      <Row item={item} fold={hasDocker ? fold : null} level="guest" />
      {hasDocker && fold.isOpen(item.key) && <div class="children"><DockerOn parent={item} fold={fold} /></div>}
    </div>
  );
}

function DockerOn({ parent, fold }: { parent: ItemView; fold: Fold }) {
  const { state } = useApp();
  return <>{Object.values(state.hosts).filter((h) => h.parentKey === parent.key).map((h) => <DockerHost key={h.id} host={h} fold={fold} nested />)}</>;
}

function DockerHost({ host, fold, nested = false }: { host: HostView; fold: Fold; nested?: boolean }) {
  const { state } = useApp();
  const id = `host:${host.id}`;
  const containers = Object.values(state.items).filter((i) => i.hostId === host.id).sort(byName);
  const projects = [...new Set(containers.map((c) => c.container?.project ?? ''))].sort((a, b) => Number(a === '') - Number(b === '') || a.localeCompare(b));
  const running = containers.filter((c) => c.status === 'ok').length;
  return (
    <div class={`docker ${nested ? 'nested' : ''}`}>
      <div class="docker-head"><Toggle id={id} fold={fold} label={host.name} />
        <strong>{host.name}</strong><span class="muted">Docker{host.version && ` ${host.version}`}{host.status === 'ok' ? `, ${running} von ${count(containers.length, 'Container läuft', 'Containern laufen')}` : ''}</span>
        <HostState host={host} /></div>
      {fold.isOpen(id) && host.status === 'ok' && host.statsAvailable === false && <p class="muted"><small>CPU und RAM der Container fehlen: Der Socket-Proxy gibt sie nicht frei. Dafür braucht er die aktuelle compose.yaml.</small></p>}
      {fold.isOpen(id) && projects.map((project) => (
        <div class="project" key={project}>
          <span class="project-name">{project || 'Ohne Projekt'}</span>
          <div>{containers.filter((c) => (c.container?.project ?? '') === project).map((c) => <ContainerRow key={c.key} item={c} />)}</div>
        </div>
      ))}
      {fold.isOpen(id) && !containers.length && host.status === 'ok' && <p class="muted">Keine Container.</p>}
    </div>
  );
}

function NameButton({ item, children }: { item: ItemView; children?: ComponentChildren }) {
  const { openItem } = useApp();
  return <button type="button" class="name-button" onClick={() => openItem(item.key)}>{item.displayName}{children}</button>;
}

function Row({ item, fold, level }: { item: ItemView; fold: Fold | null; level: 'node' | 'guest' }) {
  const { state } = useApp();
  const host = state.hosts[item.hostId];
  const t = tone(item, host);
  const m = item.metrics;
  const live = t === 'ok';
  return (
    <div class={`machine-row ${level} ${t}`}>
      <div class="machine-name">
        {fold ? <Toggle id={item.key} fold={fold} label={item.displayName} /> : <span class="fold-gap" />}
        <ServiceIcon icon={item.icon} />
        <div><NameButton item={item} />
          <div class="machine-meta"><StatusDot tone={t} /><span>{statusText(item, host)}{t === 'lost' && `, Stand ${clock(item.staleAt)}`}</span>
            {item.guest && <span>{item.guest.type === 'lxc' ? 'LXC' : 'VM'} {item.guest.vmid}</span>}
            {(item.guest?.ips ?? item.nodeIps ?? []).slice(0, 2).map((ip) => <span class="code" key={ip}>{ip}</span>)}
            {live && <span>seit {uptime(m?.uptime)}</span>}{item.muted && <span>stumm</span>}</div></div>
      </div>
      {m && (live || t === 'lost') ? (
        <div class="meters">
          <Meter label="CPU" value={m.cpu} text={m.cpus === null ? '–' : count(m.cpus, 'Kern', 'Kerne')} />
          <Meter label="RAM" value={m.mem !== null && m.maxMem ? m.mem / m.maxMem : null} text={`${bytes(m.mem)} / ${bytes(m.maxMem)}`} />
          <Meter label="Disk" value={m.disk !== null && m.maxDisk ? m.disk / m.maxDisk : null} text={m.disk === null ? bytes(m.maxDisk) : `${bytes(m.disk)} / ${bytes(m.maxDisk)}`} />
        </div>
      ) : <div class="meters" />}
      <ActionButtons item={item} compact />
    </div>
  );
}

function ContainerRow({ item }: { item: ItemView }) {
  const { state } = useApp();
  const t = tone(item, state.hosts[item.hostId]);
  return (
    <div class={`container-row ${t}`}>
      <ServiceIcon icon={item.icon} size="s" /><NameButton item={item} />
      <span class="container-status">{statusText(item, state.hosts[item.hostId])}{item.muted && ', stumm'}</span>
      <span class="container-load">{item.metrics && t !== 'lost' && <><span title="CPU, Anteil am ganzen Host">{percent(item.metrics.cpu)}</span><span title="RAM">{bytes(item.metrics.mem)}</span></>}</span>
      <span class="container-image code">{item.container!.image}</span>
      {item.url && <a class="icon-button" href={item.url} target="_blank" rel="noopener noreferrer" aria-label={`${item.displayName} öffnen`} title={item.url}><Glyph name="link" /></a>}
      <ActionButtons item={item} compact />
    </div>
  );
}
