import { startAuthentication, startRegistration, type PublicKeyCredentialCreationOptionsJSON, type PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';
import type { PasskeyView } from '../shared/types.ts';
import { api } from './api.ts';

/** Browser erlauben Passkeys nur über HTTPS mit einem Namen oder auf localhost. */
export const passkeysPossible = (): boolean => window.isSecureContext && 'PublicKeyCredential' in window && !/^[\d.]+$|^\[/.test(location.hostname);

async function ask<T>(prompt: () => Promise<T>): Promise<T> {
  try {
    return await prompt();
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    if (name === 'NotAllowedError' || name === 'AbortError') throw new Error('Abgebrochen oder Zeit abgelaufen.');
    if (name === 'InvalidStateError') throw new Error('Auf diesem Gerät gibt es schon einen Passkey für das Dashboard.');
    throw new Error('Dieses Gerät konnte den Passkey nicht verwenden.');
  }
}

export async function loginWithPasskey(): Promise<void> {
  const optionsJSON = await api<PublicKeyCredentialRequestOptionsJSON>('POST', '/passkeys/login-options', {});
  await api('POST', '/passkeys/login', await ask(() => startAuthentication({ optionsJSON })));
}

export async function addPasskey(name: string, password: string): Promise<PasskeyView[]> {
  const optionsJSON = await api<PublicKeyCredentialCreationOptionsJSON>('POST', '/passkeys/register-options', { password });
  const response = await ask(() => startRegistration({ optionsJSON }));
  return api<PasskeyView[]>('POST', '/passkeys/register', { name, response });
}
