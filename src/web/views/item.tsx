import { useEffect, useState } from 'preact/hooks';
import type { ItemView, PrefsPatch } from '../../shared/types.ts';
import { api, errorText } from '../api.ts';
import { bytes, clock, kindLabel, lastState, percent, statusText, tone, uptime } from '../format.ts';
import { ActionButtons } from '../ui/actions.tsx';
import { Dialog, Field, Glyph, Notice, ServiceIcon, StatusDot, Switch, useApp, useTask } from '../ui/basics.tsx';
import { ItemOutages } from './history.tsx';

export function ItemDialog({ item, pane, onClose }: { item: ItemView; pane: boolean; onClose: () => void }) {
  const { state, toast } = useApp();
  const host = state.hosts[item.hostId];
  const t = tone(item, host);
  const set = (patch: PrefsPatch) => api('POST', '/prefs', { key: item.key, ...patch }).catch((err) => toast(errorText(err), 'error'));
  const c = item.container;
  const m = item.metrics;
  const isService = item.kind === 'guest' || item.kind === 'container' || item.kind === 'link';
  const groups = Object.values(state.groups).sort((a, b) => a.position - b.position);
  return (
    <Dialog title={item.displayName} onClose={onClose} pane={pane} icon={<ServiceIcon icon={item.icon} size="l" />}>
      <p class={`status-line ${t}`}><StatusDot tone={t} /><strong>{statusText(item, host)}</strong>
        {t === 'lost' && <span>Stand {clock(item.staleAt)}: {lastState(item).toLowerCase()}</span>}
        {t === 'problem' && item.downSince && <span>seit {clock(item.downSince)}</span>}</p>
      {item.diskFull && m?.disk && m.maxDisk ? <Notice kind="warn">Speicher zu {percent(m.disk / m.maxDisk)} belegt</Notice> : null}
      {t === 'lost' && host?.error && <p class="muted">{host.name}: {host.error}</p>}
      <div class="row">
        {item.url && <a class="button primary" href={item.url} target="_blank" rel="noopener noreferrer"><Glyph name="link" />Öffnen</a>}
        <ActionButtons item={item} />
      </div>
      {host?.actionsEnabled && item.protectedReason && item.kind === 'container' && <p class="muted">{item.protectedReason}</p>}

      <dl class="facts">
        <dt>Typ</dt><dd>{kindLabel(item)}{item.guest && ` ${item.guest.vmid}`}</dd>
        {host && <><dt>Host</dt><dd>{host.name}{item.guest && `, Node ${item.guest.node}`}{item.storage && (item.storage.shared ? ', für mehrere Nodes' : `, Node ${item.storage.node}`)}</dd></>}
        {item.kind === 'link' && <><dt>Adresse</dt><dd class="code">{item.url}</dd></>}
        {item.displayName !== item.name && <><dt>Originalname</dt><dd>{item.name}</dd></>}
        {c && <><dt>Image</dt><dd class="code">{c.image}</dd><dt>Docker-Status</dt><dd>{c.statusText || '–'}</dd></>}
        {c?.health && <><dt>Healthcheck</dt><dd>{{ healthy: 'Gesund', unhealthy: 'Fehlerhaft', starting: 'Startet' }[c.health]}</dd></>}
        {c?.project && <><dt>Compose-Projekt</dt><dd>{c.project}</dd></>}
        {c && <><dt>Ports</dt><dd class="code">{c.ports.length ? c.ports.map((p) => <div key={`${p.ip}${p.publicPort}${p.proto}`}>{p.ip === '0.0.0.0' ? '' : `${p.ip}:`}{p.publicPort} → {p.privatePort}/{p.proto}</div>) : 'keine veröffentlicht'}</dd></>}
        {(item.guest ?? item.nodeIps) && <><dt>IP</dt><dd class="code">{(item.guest?.ips ?? item.nodeIps)!.join(', ') || 'nicht bekannt'}</dd></>}
        {c && m && <><dt>Auslastung</dt><dd>{percent(m.cpu)} CPU, {bytes(m.mem)} RAM</dd></>}
        {item.storage && <><dt>Art</dt><dd>{item.storage.type}</dd>{m && <><dt>Belegt</dt><dd>{bytes(m.disk)} von {bytes(m.maxDisk)}</dd></>}</>}
        <ProbeFact item={item} />
        {m && (item.guest ?? item.nodeIps) && <><dt>Ausstattung</dt><dd>{m.cpus ?? '–'} CPUs, {bytes(m.maxMem)} RAM, {bytes(m.maxDisk)} Disk</dd><dt>Laufzeit</dt><dd>{item.status === 'ok' ? uptime(m.uptime) : '–'}</dd></>}
      </dl>
      <ItemOutages item={item.key} />

      <div class="switches">
        {isService && <Switch label="Favorit" checked={item.favorite} onChange={(favorite) => set({ favorite })} />}
        <Switch label="Stummschalten" hint="Keine Meldung bei Ausfall" checked={item.muted} onChange={(muted) => set({ muted })} />
        {item.kind !== 'node' && <Switch label="Wichtig" hint="Meldet sich auch während der Ruhezeit sofort" checked={item.important} onChange={(important) => set({ important })} />}
        {isService && (item.url || item.custom.probe === false) && <Switch label="Erreichbarkeit prüfen" hint="Ruft regelmäßig den Link auf und meldet, wenn nichts mehr antwortet" checked={item.custom.probe !== false} onChange={(on) => set({ probe: on ? null : false })} />}
        {isService && <Switch label="Auf der Startseite zeigen" checked={item.visible} onChange={(visible) => set({ visible })} />}
      </div>
      {isService && <Field label="Gruppe" hint={groups.length ? undefined : 'Gruppen legst du auf der Startseite unter „Anordnen“ an.'}>
        <select value={item.groupId ?? ''} onChange={(e) => set({ groupId: e.currentTarget.value ? Number(e.currentTarget.value) : null })}>
          <option value="">Keine</option>
          {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
        </select></Field>}
      {item.kind !== 'node' && <Customize item={item} />}
      {item.kind === 'link' && <RemoveLink item={item} onClose={onClose} />}
    </Dialog>
  );
}

function ProbeFact({ item }: { item: ItemView }) {
  const { probe } = item;
  if (!probe || probe.status === 'pending') return null;
  return <><dt>Weboberfläche</dt><dd>{probe.status === 'ok'
    ? `Antwortet in ${probe.ms} ms (${probe.detail}), geprüft ${clock(probe.at)}`
    : `Antwortet nicht (${probe.detail}), geprüft ${clock(probe.at)}${probe.everOk ? '' : '. Hat noch nie geantwortet, deshalb kein Alarm'}`}</dd></>;
}

function RemoveLink({ item, onClose }: { item: ItemView; onClose: () => void }) {
  const { toast } = useApp();
  const [sure, setSure] = useState(false);
  const remove = () => api('DELETE', `/links/${item.key.slice(2)}`, {}).then(() => { onClose(); toast('Link gelöscht'); }, (err) => toast(errorText(err), 'error'));
  return sure
    ? <div class="dialog-actions"><button type="button" class="button" onClick={() => setSure(false)}>Behalten</button><button type="button" class="button danger" onClick={remove}>Endgültig löschen</button></div>
    : <button type="button" class="button quiet danger-text" onClick={() => setSure(true)}>Link löschen …</button>;
}

type LinkMode = 'auto' | 'custom' | 'none';

function Customize({ item }: { item: ItemView }) {
  const { toast } = useApp();
  const [name, setName] = useState(item.custom.name ?? '');
  const [icon, setIcon] = useState<string | null>(item.custom.icon);
  const [mode, setMode] = useState<LinkMode>(item.urlSource);
  const [url, setUrl] = useState(item.custom.url || item.url || '');
  const own = item.kind === 'link';
  const task = useTask();
  const save = (e: Event) => {
    e.preventDefault();
    void task.run(async () => {
      if (mode === 'custom' && !url.trim()) throw new Error('Bitte einen Link eintragen oder „Kein Link“ wählen.');
      await api('POST', '/prefs', { key: item.key, name: name.trim() || null, icon, url: mode === 'auto' ? null : mode === 'none' ? '' : url });
      toast('Gespeichert');
    });
  };
  return (
    <details class="customize">
      <summary>Name, Icon{item.kind !== 'storage' && ' und Link'} anpassen</summary>
      <form onSubmit={save}>
      <Field label="Name"><input value={name} maxLength={60} placeholder={item.custom.name ? item.name : item.displayName} onInput={(e) => setName(e.currentTarget.value)} /></Field>
      <IconPicker item={item} value={icon} onChange={setIcon} />
      {own && <Field label="Adresse"><input class="code" inputMode="url" value={url} onInput={(e) => setUrl(e.currentTarget.value)} /></Field>}
      {item.kind !== 'storage' && !own && <Field label="Link">
        <select value={mode} onChange={(e) => setMode(e.currentTarget.value as LinkMode)}>
          <option value="auto">{item.urlSuggestions[0] ? `Automatisch: ${item.urlSuggestions[0]}` : 'Automatisch (kein Vorschlag vorhanden)'}</option>
          <option value="custom">Eigener Link</option>
          <option value="none">Kein Link</option>
        </select>
      </Field>}
      {mode === 'custom' && !own && (
        <div class="field">
          <input type="text" inputMode="url" aria-label="Eigener Link" placeholder="https://" value={url} onInput={(e) => setUrl(e.currentTarget.value)} />
          {item.urlSuggestions.length > 0 && <div class="chips">{item.urlSuggestions.map((s) => <button type="button" class="chip" key={s} onClick={() => setUrl(s)}>{s}</button>)}</div>}
        </div>
      )}
      {task.error && <Notice kind="error">{task.error}</Notice>}
      <button class="button" disabled={task.busy}>Anpassungen speichern</button>
      </form>
    </details>
  );
}

interface IconHit { slug: string; title: string; color: string }

function IconPicker({ item, value, onChange }: { item: ItemView; value: string | null; onChange: (v: string | null) => void }) {
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<IconHit[]>([]);
  useEffect(() => {
    const q = query.trim();
    if (!q) { setHits([]); return; }
    let current = true;
    const timer = setTimeout(() => { api<IconHit[]>('GET', `/icons?q=${encodeURIComponent(q)}`).then((r) => current && setHits(r), () => {}); }, 200);
    return () => { current = false; clearTimeout(timer); };
  }, [query]);
  const text = query.trim();
  const isShort = text !== '' && [...text].length <= 3;
  return (
    <div class="field">
      <Field label="Icon"><input value={query} onInput={(e) => setQuery(e.currentTarget.value)} placeholder="Marke suchen oder Emoji eingeben" /></Field>
      <div class="icon-hits">
        <button type="button" class={value === null ? 'chosen' : ''} onClick={() => onChange(null)}>Automatisch</button>
        {value !== null && !hits.some((h) => value === `brand:${h.slug}`) && <button type="button" class="chosen">{value.startsWith('text:') ? value.slice(5) : <>{value.slice(6)}</>}</button>}
        {isShort && <button type="button" onClick={() => onChange(`text:${text}`)}>„{text}“ als Text</button>}
        {hits.map((h) => (
          <button type="button" key={h.slug} title={h.title} aria-label={h.title} class={value === `brand:${h.slug}` ? 'chosen brand' : 'brand'} onClick={() => onChange(`brand:${h.slug}`)}>
            <ServiceIcon size="s" icon={{ kind: 'brand', value: h.slug, color: h.color }} /></button>
        ))}
      </div>
      {text && !hits.length && !isShort && <small>Kein Icon für „{text}“ zu {item.displayName} gefunden.</small>}
    </div>
  );
}
