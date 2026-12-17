// The person's signature on the requests that change things (card 023cba88).
//
// The desktop shell holds an Ed25519 private key in the system keychain (Rust:
// `person_key.rs`). Every write to the data server carries a signature of
// `METHOD\npath\ntimestamp`, which the server checks against the PUBLIC key
// the app enrolled once. An agent that runs on this machine can add the
// interface mark to a curl, but it cannot read the key out of the keychain
// through the app, so it cannot sign.
//
// Signing is best effort here: when the command fails (an older shell, no
// keychain) the request goes out unsigned and the server decides.

import { tauriInvoke } from './tauri';

export const PERSON_SIGNATURE_HEADER = 'X-Topics-Person-Signature';

/** The header a write must carry, or null when the shell cannot sign. */
export async function personSignatureHeader(method: string, path: string): Promise<string | null> {
  try {
    const signed = await tauriInvoke<string>('person_sign', { method: method.toUpperCase(), path });
    return typeof signed === 'string' && signed.includes('.') ? signed : null;
  } catch {
    return null;
  }
}

/** What `enrollPersonKey` needs to reach the server: `apiFetch`, injected so this file stays below `net.ts`. */
type Send = (path: string, init?: RequestInit) => Promise<Response>;

/**
 * Registers the app's public key with the server (first one wins, the server
 * keeps it). Safe to call at every start: an already enrolled key answers ok.
 * Returns whether the server holds this app's key afterwards.
 */
export async function enrollPersonKey(send: Send): Promise<boolean> {
  let publicKey: string;
  try {
    publicKey = await tauriInvoke<string>('person_public_key');
  } catch {
    return false;
  }
  if (typeof publicKey !== 'string' || !publicKey) return false;
  try {
    const res = await send('/api/person-key', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Topics-Action-Origin': 'interface' },
      body: JSON.stringify({ publicKey }),
    });
    return res.ok;
  } catch {
    return false;
  }
}
