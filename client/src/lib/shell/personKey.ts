// The person's signature on the requests that change things (card 023cba88, v2).
//
// The desktop shell holds an Ed25519 private key in the system keychain (Rust:
// `person_key.rs`). Every write to the data server carries a signature over
// `v2 / METHOD / path+query / sha256(body) / timestamp / nonce`, which the
// server checks against the PUBLIC key registered once. An agent that runs on
// this machine can add the interface mark to a curl, but it cannot read the key
// out of the keychain through the app, so it cannot sign.
//
// The page computes what it can see (path with query, hash of the body bytes);
// Rust adds the timestamp and a fresh nonce and signs.
//
// Signing is best effort here: when the command fails (an older shell, no
// keychain) the request goes out unsigned and the server decides.

import { tauriInvoke } from './tauri';

export const PERSON_SIGNATURE_HEADER = 'X-Topics-Person-Signature';

/** The verdict the shell gives on its key (Rust `PersonKeyStatus`). */
export interface PersonKeyStatus {
  state: 'ok' | 'missing' | 'mismatch' | 'keychain_error';
  /** A short English line for the alarm, when there is something to fix. */
  remedy: string | null;
  /** True when the shell publishes the public key itself (macOS keychain): the page must not enrol it. */
  managed: boolean;
}

const STATES: ReadonlySet<string> = new Set(['ok', 'missing', 'mismatch', 'keychain_error']);

function parseStatus(raw: unknown): PersonKeyStatus | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as { state?: unknown; remedy?: unknown; managed?: unknown };
  if (typeof o.state !== 'string' || !STATES.has(o.state)) return null;
  return {
    state: o.state as PersonKeyStatus['state'],
    remedy: typeof o.remedy === 'string' ? o.remedy : null,
    managed: o.managed === true,
  };
}

/** Asks the shell for the verdict on its key. `retry` opens the keychain again. Null off Tauri or on an older shell. */
export async function readPersonKeyStatus(retry = false): Promise<PersonKeyStatus | null> {
  try {
    return parseStatus(await tauriInvoke<unknown>('person_key_status', { retry }));
  } catch {
    return null;
  }
}

/** The person's explicit choice to trust this app's key: the alarm button. */
export async function replacePersonKey(): Promise<PersonKeyStatus | null> {
  try {
    return parseStatus(await tauriInvoke<unknown>('person_key_replace'));
  } catch {
    return null;
  }
}

const EMPTY = new Uint8Array(0);

/** The bytes a body travels as, or null when they cannot be read ahead (a form with files, a stream). */
async function inspect(body: unknown): Promise<Uint8Array | null> {
  if (body === undefined || body === null) return EMPTY;
  if (typeof body === 'string') return new TextEncoder().encode(body);
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return new TextEncoder().encode(body.toString());
  if (typeof Blob !== 'undefined' && body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  return null;
}

/**
 * The body bytes of a request about to leave: the `init` body when it has one,
 * else the body of the `Request` that was passed in. Null when they cannot be
 * known, in which case the caller sends the request unsigned.
 */
export async function requestBodyBytes(init: RequestInit | undefined, request?: Request): Promise<Uint8Array | null> {
  if (init && 'body' in init && init.body !== undefined) return inspect(init.body);
  if (!request || request.body === null) return EMPTY;
  try {
    return new Uint8Array(await request.clone().arrayBuffer());
  } catch {
    return null;
  }
}

/** sha256 of the bytes, lower-case hex: what the signed payload carries. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The header a write must carry, or null when the shell cannot sign.
 * `path` is the pathname plus the query, exactly as the server sees it.
 */
export async function personSignatureHeader(method: string, path: string, body: Uint8Array): Promise<string | null> {
  try {
    const bodyHash = await sha256Hex(body);
    const signed = await tauriInvoke<string>('person_sign', { method: method.toUpperCase(), path, bodyHash });
    return typeof signed === 'string' && signed.split('.').length === 3 ? signed : null;
  } catch {
    return null;
  }
}

/** What `enrollPersonKey` needs to reach the server: `apiFetch`, injected so this file stays below `net.ts`. */
type Send = (path: string, init?: RequestInit) => Promise<Response>;

/**
 * Registers the app's public key with the server where the page has to
 * (Linux, Windows: first one wins, the server keeps it). Safe to call at every
 * start: an already enrolled key answers ok. On macOS the shell writes the
 * key into the keychain itself and the server answers 409 to this POST, so the
 * page does not send it. Returns whether the server holds this app's key afterwards.
 */
export async function enrollPersonKey(send: Send): Promise<boolean> {
  const status = await readPersonKeyStatus();
  if (status?.managed) return false;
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
