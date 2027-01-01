import { useState } from 'preact/hooks';
import { api } from '../api.ts';
import { loginWithPasskey, passkeysPossible } from '../passkey.ts';
import { Field, Glyph, Notice, useTask } from '../ui/basics.tsx';

export function Login({ setup, demo, passkey, onDone }: { setup: boolean; demo: boolean; passkey: boolean; onDone: () => void }) {
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const task = useTask();
  const submit = (e: Event) => {
    e.preventDefault();
    void task.run(async () => {
      if (setup && password !== repeat) throw new Error('Die Passwörter stimmen nicht überein.');
      await api('POST', setup ? '/setup' : '/login', { password });
      onDone();
    });
  };
  return (
    <main class="center">
      <form class="login" onSubmit={submit}>
        <img src="/icon.svg" alt="" />
        <h1>{setup ? 'Passwort festlegen' : 'Homelab-Zentrale'}</h1>
        {setup && <p class="muted">Damit schützt du das Dashboard. Mindestens 10 Zeichen.</p>}
        {demo && <Notice kind="info">Demo-Modus: alle Hosts sind simuliert.</Notice>}
        <input type="text" name="username" autocomplete="username" value="admin" hidden readOnly />
        <Field label="Passwort">
          <input type="password" autocomplete={setup ? 'new-password' : 'current-password'} required minLength={setup ? 10 : undefined} autofocus
            value={password} onInput={(e) => setPassword(e.currentTarget.value)} />
        </Field>
        {setup && <Field label="Passwort wiederholen">
          <input type="password" autocomplete="new-password" required value={repeat} onInput={(e) => setRepeat(e.currentTarget.value)} />
        </Field>}
        {task.error && <Notice kind="error">{task.error}</Notice>}
        <button class="button primary" disabled={task.busy}>{setup ? 'Passwort speichern' : 'Anmelden'}</button>
        {passkey && passkeysPossible() && <button type="button" class="button" disabled={task.busy} onClick={() => task.run(async () => { await loginWithPasskey(); onDone(); })}><Glyph name="key" />Mit Passkey anmelden</button>}
      </form>
    </main>
  );
}
