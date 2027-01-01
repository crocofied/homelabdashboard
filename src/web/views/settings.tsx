import { useEffect, useState } from 'preact/hooks';
import type { HostAddress, HostInput, HostType, HostView, MonitoringSettings, NotificationSettings, PasskeyView, TestResult, WatchdogSettings } from '../../shared/types.ts';
import { api, errorText } from '../api.ts';
import { clock } from '../format.ts';
import { addPasskey, passkeysPossible } from '../passkey.ts';
import { Dialog, Field, Glyph, Notice, StatusDot, Switch, useApp, useTask } from '../ui/basics.tsx';

export function Settings() {
  return (
    <>
      <header class="page-head"><h1>Einstellungen</h1></header>
      <Hosts /><Notifications /><Monitoring /><Watchdog /><Passkeys /><Password />
    </>
  );
}

function Hosts() {
  const { state } = useApp();
  const [editing, setEditing] = useState<{ type: HostType; id?: number } | null>(null);
  const hosts = Object.values(state.hosts);
  const host = editing?.id ? state.hosts[editing.id] : undefined;
  return (
    <section class="panel">
      <h2>Hosts</h2>
      <p class="muted">LXCs, VMs und Container auf diesen Hosts werden automatisch gefunden.</p>
      <ul class="host-list">
        {hosts.map((h) => (
          <li key={h.id}>
            <StatusDot tone={h.status === 'ok' ? 'ok' : h.status === 'connecting' ? 'busy' : 'lost'} />
            <div><strong>{h.name}</strong>
              <small>{h.type === 'proxmox' ? 'Proxmox' : 'Docker'}, <span class="code">{h.addresses[0]!.url.replace(/^https?:\/\//, '')}</span>{h.addresses.length > 1 && ` +${h.addresses.length - 1}`}, Aktionen {h.actionsEnabled ? 'an' : 'aus'}{h.muted && ', stumm'}</small>
              {h.status === 'unreachable' && <small class="error-text">{h.error}. Letzte Daten: {clock(h.lastDataAt)}</small>}</div>
            <button type="button" class="button" onClick={() => setEditing({ type: h.type, id: h.id })}>Bearbeiten</button>
          </li>
        ))}
      </ul>
      <div class="row">
        <button type="button" class="button" onClick={() => setEditing({ type: 'proxmox' })}><Glyph name="plus" />Proxmox-Host</button>
        <button type="button" class="button" onClick={() => setEditing({ type: 'docker' })}><Glyph name="plus" />Docker-Host</button>
      </div>
      {editing && (!editing.id || host) && <HostDialog key={editing.id ?? editing.type} type={editing.type} host={host} onClose={() => setEditing(null)} />}
    </section>
  );
}

function HostDialog({ type, host, onClose }: { type: HostType; host: HostView | undefined; onClose: () => void }) {
  const { state, toast } = useApp();
  const pve = type === 'proxmox';
  const [name, setName] = useState(host?.name ?? '');
  const [addresses, setAddresses] = useState<HostAddress[]>(host?.addresses ?? [{ url: '', fingerprint: null }]);
  const [tokenId, setTokenId] = useState(host?.tokenId ?? '');
  const [secret, setSecret] = useState('');
  const [actionsEnabled, setActions] = useState(host?.actionsEnabled ?? false);
  const [muted, setMuted] = useState(host?.muted ?? false);
  const [parent, setParent] = useState(!host || host.parentMode === 'auto' ? 'auto' : host.parentMode === 'none' ? 'none' : host.parentKey ?? 'auto');
  const [result, setResult] = useState<TestResult | null>(null);
  const [removing, setRemoving] = useState(false);
  const task = useTask();

  const input = (list = addresses): HostInput => ({
    id: host?.id, type, name: name.trim() || list[0]!.url.replace(/^https?:\/\//, '').replace(/:\d+$/, ''), addresses: list, tokenId, secret, actionsEnabled, muted, parent,
  });
  const test = (list = addresses) => task.run(async () => { setResult(null); setResult(await api<TestResult>('POST', '/hosts/test', input(list))); });
  const save = (e: Event) => {
    e.preventDefault();
    void task.run(async () => { await api('POST', '/hosts', input()); toast('Host gespeichert'); onClose(); });
  };
  const setAddress = (i: number, patch: Partial<HostAddress>) => { setResult(null); setAddresses(addresses.map((a, j) => (j === i ? { ...a, ...patch } : a))); };
  const trust = (i: number, fingerprint: string) => {
    const next = addresses.map((a, j) => (j === i ? { ...a, fingerprint } : a));
    setAddresses(next);
    void test(next);
  };
  const targets = Object.values(state.items).filter((i) => i.kind === 'node' || i.kind === 'guest')
    .sort((a, b) => a.hostId - b.hostId || Number(a.kind !== 'node') - Number(b.kind !== 'node') || (a.guest?.vmid ?? 0) - (b.guest?.vmid ?? 0));
  const autoTarget = host?.parentMode === 'auto' && host.parentKey ? state.items[host.parentKey]?.displayName : null;

  if (removing && host) {
    return (
      <Dialog title={`${host.name} entfernen?`} onClose={() => setRemoving(false)}>
        <p>Der Host verschwindet aus dem Dashboard, zusammen mit eigenen Namen, Icons und Links seiner Dienste. Auf dem Host selbst ändert sich nichts.</p>
        {task.error && <Notice kind="error">{task.error}</Notice>}
        <div class="dialog-actions"><button type="button" class="button" onClick={() => setRemoving(false)}>Abbrechen</button>
          <button type="button" class="button danger" disabled={task.busy} onClick={() => task.run(async () => { await api('DELETE', `/hosts/${host.id}`); onClose(); toast('Host entfernt'); })}>Host entfernen</button></div>
      </Dialog>
    );
  }

  return (
    <Dialog wide title={host ? `${host.name} bearbeiten` : pve ? 'Proxmox-Host eintragen' : 'Docker-Host eintragen'} onClose={onClose}>
      <form onSubmit={save} autocomplete="off">
        <Field label="Name"><input value={name} maxLength={60} placeholder={pve ? 'z. B. Proxmox' : 'z. B. docker-media'} onInput={(e) => setName(e.currentTarget.value)} /></Field>
        {addresses.map((a, i) => (
          <fieldset key={i}>
            <Field label={i === 0 ? 'Adresse' : `Weitere Cluster-Adresse ${i}`} hint={i === 0 ? (pve ? 'Tailscale-IP des Nodes, Port 8006 wird ergänzt' : 'Tailscale-IP des Docker-Hosts, Port 2375 wird ergänzt') : undefined}
              after={i > 0 && <button type="button" class="icon-button" aria-label="Adresse entfernen" onClick={() => setAddresses(addresses.filter((_, j) => j !== i))}><Glyph name="close" /></button>}>
              <input class="code" required value={a.url} placeholder="100.64.0.11" onInput={(e) => setAddress(i, { url: e.currentTarget.value, fingerprint: null })} />
            </Field>
            {(pve || a.url.startsWith('https:')) && <Field label="Zertifikat-Fingerprint (SHA-256)" hint="Erst leer lassen. „Verbindung testen“ zeigt ihn an, falls das Zertifikat selbstsigniert ist.">
              <input class="code" value={a.fingerprint ?? ''} onInput={(e) => setAddress(i, { fingerprint: e.currentTarget.value || null })} /></Field>}
            {result?.addresses[i] && !result.addresses[i]!.ok && addresses.length > 1 && <Notice kind="error">{result.addresses[i]!.error}</Notice>}
            {result?.addresses[i]?.seenFingerprint && (
              <Notice kind="warn">
                <p>{a.fingerprint ? 'Der Server zeigt ein anderes Zertifikat als hinterlegt. Das passiert nach einer Erneuerung, kann aber auch ein Angriff sein.' : 'Der Server nutzt ein selbstsigniertes Zertifikat.'} Vergleiche diesen Fingerprint mit Proxmox: Node → System → Zertifikate (pveproxy-ssl.pem, sonst pve-ssl.pem).</p>
                <p class="code wrap">{result.addresses[i]!.seenFingerprint}</p>
                <button type="button" class="button" onClick={() => trust(i, result.addresses[i]!.seenFingerprint!)}>Stimmt überein, übernehmen</button>
              </Notice>
            )}
          </fieldset>
        ))}
        {pve && <button type="button" class="button quiet" onClick={() => setAddresses([...addresses, { url: '', fingerprint: null }])}><Glyph name="plus" />Weitere Cluster-Adresse, falls dieser Node ausfällt</button>}
        {pve && <>
          <Field label="Token-ID"><input class="code" required value={tokenId} placeholder="homelab@pve!dashboard" onInput={(e) => setTokenId(e.currentTarget.value)} /></Field>
          <Field label="Secret" hint="Wird verschlüsselt gespeichert und nie wieder angezeigt.">
            <input type="password" class="code" autocomplete="new-password" required={!host?.hasSecret} value={secret} placeholder={host?.hasSecret ? 'Gespeichert, leer lassen zum Behalten' : 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx'} onInput={(e) => setSecret(e.currentTarget.value)} /></Field>
        </>}
        {!pve && <Field label="Läuft auf" hint={parent === 'auto' ? (autoTarget ? `Per IP erkannt: ${autoTarget}` : 'Wird anhand der IP erkannt. Ohne Treffer steht der Host eigenständig.') : undefined}>
          <select value={parent} onChange={(e) => setParent(e.currentTarget.value)}>
            <option value="auto">Automatisch zuordnen</option><option value="none">Eigenständig, nicht auf Proxmox</option>
            {targets.map((i) => <option key={i.key} value={i.key}>{i.kind === 'node' ? `Node ${i.displayName}` : `${i.guest!.type === 'lxc' ? 'LXC' : 'VM'} ${i.guest!.vmid} ${i.displayName}`}</option>)}
          </select></Field>}
        <div class="switches">
          <Switch label="Aktionen erlauben" hint={pve ? 'Start, Stop und Neustart von LXCs und VMs. Der Token braucht dafür VM.PowerMgmt.' : 'Start, Stop und Neustart von Containern. Braucht den Socket-Proxy aus „mit-aktionen“.'} checked={actionsEnabled} onChange={setActions} />
          <Switch label="Host stummschalten" hint="Keine Meldung, wenn der ganze Host ausfällt" checked={muted} onChange={setMuted} />
        </div>
        {result && <Notice kind={result.ok ? 'ok' : 'error'}>{result.summary}{result.ok && result.canAct !== null && ` Aktionen: ${result.canAct ? 'möglich' : 'nicht möglich, nur Lesen'}.`}</Notice>}
        {result?.warnings.map((w) => <Notice key={w} kind="warn">{w}</Notice>)}
        {task.error && <Notice kind="error">{task.error}</Notice>}
        <div class="dialog-actions">
          {host && <button type="button" class="button quiet danger-text" onClick={() => setRemoving(true)}>Entfernen …</button>}
          <span class="spacer" />
          <button type="button" class="button" disabled={task.busy || !addresses[0]!.url.trim()} onClick={() => test()}>{task.busy ? 'Moment …' : 'Verbindung testen'}</button>
          <button class="button primary" disabled={task.busy}>Speichern</button>
        </div>
      </form>
    </Dialog>
  );
}

const randomTopic = (): string => `homelab-${[...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(36).padStart(2, '0')).join('')}`;

function Notifications() {
  const { state, toast } = useApp();
  const [form, setForm] = useState<NotificationSettings | null>(null);
  const [token, setToken] = useState('');
  const task = useTask();
  useEffect(() => { api<NotificationSettings>('GET', '/notifications').then(setForm, () => {}); }, []);
  if (!form) return <section class="panel"><h2>Benachrichtigungen</h2><p class="muted">Wird geladen …</p></section>;
  const set = (patch: Partial<NotificationSettings>) => setForm({ ...form, ...patch });
  const payload = () => ({ enabled: form.enabled, server: form.server, topic: form.topic, token: token || (form.hasToken ? '' : null) });
  const isPublic = /^https?:\/\/ntfy\.sh\/?$/.test(form.server.trim());
  const delay = state.meta.alertDelaySeconds;
  return (
    <section class="panel">
      <h2>Benachrichtigungen</h2>
      <p class="muted">Meldung über ntfy, wenn etwas länger als {delay >= 60 ? `${Math.round(delay / 60)} Minuten` : `${delay} Sekunden`} ausfällt und wenn es wieder läuft.{state.meta.demo && ' Im Demo-Modus verkürzt, sonst 2 Minuten.'}</p>
      <form onSubmit={(e) => { e.preventDefault(); void task.run(async () => { setForm(await api<NotificationSettings>('PUT', '/notifications', payload())); setToken(''); toast('Benachrichtigungen gespeichert'); }); }}>
        <Switch label="Benachrichtigungen senden" checked={form.enabled} onChange={(enabled) => set({ enabled })} />
        <Field label="Server"><input class="code" required value={form.server} onInput={(e) => set({ server: e.currentTarget.value })} /></Field>
        <Field label="Topic" hint={isPublic ? 'Auf ntfy.sh kann jeder mitlesen, der das Topic kennt. Nimm ein zufälliges.' : undefined}
          after={<button type="button" class="button" onClick={() => set({ topic: randomTopic() })}>Zufällig</button>}>
          <input class="code" value={form.topic} onInput={(e) => set({ topic: e.currentTarget.value })} /></Field>
        <Field label="Zugriffstoken (optional)" hint={form.hasToken ? <button type="button" class="link-button" onClick={() => { set({ hasToken: false }); setToken(''); }}>Gespeichertes Token entfernen</button> : undefined}>
          <input type="password" class="code" autocomplete="new-password" value={token} placeholder={form.hasToken ? 'Gespeichert, leer lassen zum Behalten' : 'tk_…'} onInput={(e) => setToken(e.currentTarget.value)} /></Field>
        {state.meta.ntfyError && <Notice kind="error">Letzter Versand fehlgeschlagen: {state.meta.ntfyError}. Wird automatisch wiederholt.</Notice>}
        {task.error && <Notice kind="error">{task.error}</Notice>}
        <div class="row">
          <button type="button" class="button" disabled={task.busy || !form.topic} onClick={() => task.run(async () => { await api('POST', '/notifications/test', payload()); toast('Testnachricht gesendet'); })}>Testnachricht senden</button>
          <button class="button primary" disabled={task.busy}>Speichern</button>
        </div>
      </form>
    </section>
  );
}

function Monitoring() {
  const { toast } = useApp();
  const [form, setForm] = useState<MonitoringSettings | null>(null);
  const task = useTask();
  useEffect(() => { api<MonitoringSettings>('GET', '/monitoring').then(setForm, () => {}); }, []);
  if (!form) return null;
  const { disk, quiet } = form;
  const setDisk = (patch: Partial<MonitoringSettings['disk']>) => setForm({ ...form, disk: { ...disk, ...patch } });
  const setQuiet = (patch: Partial<MonitoringSettings['quiet']>) => setForm({ ...form, quiet: { ...quiet, ...patch } });
  return (
    <section class="panel">
      <h2>Speicher und Ruhezeit</h2>
      <form onSubmit={(e) => { e.preventDefault(); void task.run(async () => { setForm(await api<MonitoringSettings>('PUT', '/monitoring', form)); toast('Einstellungen gespeichert'); }); }}>
        <Switch label="Vor vollem Speicher warnen" hint="Gilt für Nodes, LXCs und Proxmox-Speicher. Bei VMs kennt Proxmox die Belegung nicht." checked={disk.enabled} onChange={(enabled) => setDisk({ enabled })} />
        {disk.enabled && <Field label="Warnen ab (Prozent)"><input class="short" type="number" min={50} max={99} required value={disk.percent} onInput={(e) => setDisk({ percent: Number(e.currentTarget.value) })} /></Field>}
        <Switch label="Ruhezeit" hint="Sofort melden sich dann nur Hosts, Nodes und Dienste, die als „Wichtig“ markiert sind. Alles andere kommt danach in einer Sammelmeldung." checked={quiet.enabled} onChange={(enabled) => setQuiet({ enabled })} />
        {quiet.enabled && <div class="row times">
          <Field label="Von"><input type="time" required value={quiet.from} onInput={(e) => setQuiet({ from: e.currentTarget.value })} /></Field>
          <Field label="Bis"><input type="time" required value={quiet.to} onInput={(e) => setQuiet({ to: e.currentTarget.value })} /></Field>
        </div>}
        {task.error && <Notice kind="error">{task.error}</Notice>}
        <div class="row"><button class="button primary" disabled={task.busy}>Speichern</button></div>
      </form>
    </section>
  );
}

function Watchdog() {
  const { state, toast } = useApp();
  const [info, setInfo] = useState<WatchdogSettings | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [url, setUrl] = useState('');
  const [remove, setRemove] = useState(false);
  const task = useTask();
  const error = state.meta.watchdogError;
  useEffect(() => { api<WatchdogSettings>('GET', '/watchdog').then((w) => setEnabled(w.enabled), () => {}); }, []);
  useEffect(() => {
    const load = () => api<WatchdogSettings>('GET', '/watchdog').then(setInfo, () => {});
    void load();
    const timer = setInterval(load, 15_000);
    return () => clearInterval(timer);
  }, [error]);
  if (!info) return null;
  const stored = info.hasUrl && !remove;
  const payload = () => ({ enabled, url: url || (stored ? '' : null) });
  return (
    <section class="panel">
      <h2>Totmannschalter</h2>
      <p class="muted">Fällt das Dashboard selbst aus, kann es nichts mehr melden. Deshalb schickt es alle {info.intervalSeconds} Sekunden ein Lebenszeichen an einen Dienst außerhalb, zum Beispiel healthchecks.io. Bleibt es aus, schlägt dieser Dienst Alarm.</p>
      <form onSubmit={(e) => { e.preventDefault(); void task.run(async () => { setInfo(await api<WatchdogSettings>('PUT', '/watchdog', payload())); setUrl(''); setRemove(false); toast('Totmannschalter gespeichert'); }); }}>
        <Switch label="Lebenszeichen senden" checked={enabled} onChange={setEnabled} />
        <Field label="Ping-Adresse" hint={stored
          ? <>Gespeichert für {info.host}. <button type="button" class="link-button" onClick={() => { setRemove(true); setEnabled(false); }}>Entfernen</button></>
          : 'Wird verschlüsselt gespeichert und nicht wieder angezeigt.'}>
          <input class="code" type="text" inputMode="url" autocomplete="off" value={url} placeholder={stored ? 'Gespeichert, leer lassen zum Behalten' : 'https://hc-ping.com/…'} onInput={(e) => setUrl(e.currentTarget.value)} /></Field>
        {error ? <Notice kind="error">Letztes Lebenszeichen fehlgeschlagen: {error}</Notice> : info.enabled && info.lastOkAt && <p class="muted">Letztes Lebenszeichen: {clock(info.lastOkAt)}</p>}
        {task.error && <Notice kind="error">{task.error}</Notice>}
        <div class="row">
          <button type="button" class="button" disabled={task.busy || (!url && !stored)} onClick={() => task.run(async () => { await api('POST', '/watchdog/test', payload()); toast('Lebenszeichen angekommen'); })}>Jetzt testen</button>
          <button class="button primary" disabled={task.busy}>Speichern</button>
        </div>
      </form>
    </section>
  );
}

function Passkeys() {
  const { toast } = useApp();
  const [list, setList] = useState<PasskeyView[]>([]);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const task = useTask();
  useEffect(() => { api<PasskeyView[]>('GET', '/passkeys').then(setList, () => {}); }, []);
  const add = (e: Event) => {
    e.preventDefault();
    void task.run(async () => { setList(await addPasskey(name, password)); setName(''); setPassword(''); toast('Passkey hinzugefügt'); });
  };
  const remove = (key: PasskeyView) => api<PasskeyView[]>('POST', '/passkeys/remove', { id: key.id }).then((l) => { setList(l); toast('Passkey entfernt'); }, (err) => toast(errorText(err), 'error'));
  return (
    <section class="panel">
      <h2>Passkeys</h2>
      <p class="muted">Anmelden mit Fingerabdruck, Gesicht oder Geräte-PIN. Das Passwort funktioniert weiterhin.</p>
      {list.length > 0 && <ul class="host-list">{list.map((k) => (
        <li key={k.id}><Glyph name="key" />
          <div><strong>{k.name}</strong><small>{k.rpId}, {k.lastUsedAt ? `zuletzt benutzt ${clock(k.lastUsedAt)}` : 'noch nicht benutzt'}</small></div>
          <button type="button" class="button" aria-label={`Passkey ${k.name} entfernen`} onClick={() => remove(k)}>Entfernen</button></li>
      ))}</ul>}
      {passkeysPossible() ? (
        <form onSubmit={add}>
          <input type="text" name="username" autocomplete="username" value="admin" hidden readOnly />
          <Field label="Name des Geräts"><input value={name} maxLength={60} placeholder="z. B. Handy" onInput={(e) => setName(e.currentTarget.value)} /></Field>
          <Field label="Passwort zur Bestätigung"><input type="password" autocomplete="current-password" required value={password} onInput={(e) => setPassword(e.currentTarget.value)} /></Field>
          {task.error && <Notice kind="error">{task.error}</Notice>}
          <div class="row"><button class="button primary" disabled={task.busy}>Passkey hinzufügen</button></div>
        </form>
      ) : <Notice kind="info">Browser erlauben Passkeys nur über eine HTTPS-Adresse. Mit „tailscale serve“ bekommst du eine, die README erklärt es unter „HTTPS und Passkeys“. Öffne das Dashboard danach unter dieser Adresse.</Notice>}
    </section>
  );
}

function Password() {
  const { toast } = useApp();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [repeat, setRepeat] = useState('');
  const task = useTask();
  const submit = (e: Event) => {
    e.preventDefault();
    void task.run(async () => {
      if (next !== repeat) throw new Error('Die neuen Passwörter stimmen nicht überein.');
      await api('POST', '/password', { current, next });
      setCurrent(''); setNext(''); setRepeat('');
      toast('Passwort geändert, andere Geräte sind abgemeldet');
    });
  };
  const logout = () => api('POST', '/logout', {}).finally(() => window.dispatchEvent(new Event('abgemeldet')));
  return (
    <section class="panel">
      <h2>Passwort</h2>
      <form onSubmit={submit}>
        <input type="text" name="username" autocomplete="username" value="admin" hidden readOnly />
        <Field label="Aktuelles Passwort"><input type="password" autocomplete="current-password" required value={current} onInput={(e) => setCurrent(e.currentTarget.value)} /></Field>
        <Field label="Neues Passwort" hint="Mindestens 10 Zeichen"><input type="password" autocomplete="new-password" minLength={10} required value={next} onInput={(e) => setNext(e.currentTarget.value)} /></Field>
        <Field label="Neues Passwort wiederholen"><input type="password" autocomplete="new-password" required value={repeat} onInput={(e) => setRepeat(e.currentTarget.value)} /></Field>
        {task.error && <Notice kind="error">{task.error}</Notice>}
        <div class="row"><button class="button primary" disabled={task.busy}>Passwort ändern</button>
          <button type="button" class="button" onClick={logout}><Glyph name="logout" />Abmelden</button></div>
      </form>
    </section>
  );
}
