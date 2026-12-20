// Passkey signature for the phone (PWA): the counterpart of the desktop shell key.
//
// Outside Tauri there is no Secure Enclave key held by the shell, so the phone signs
// the writes the server reserves for the person (`person_only`) with a WebAuthn passkey.
// The server contract lives in `server/lib/person-passkey.ts`: the header carries
// `ts.nonce.credentialId.authenticatorData.clientDataJSON.signature` (all base64url) and the
// assertion challenge is base64url(sha256(payload)), payload = `v2\nMETHOD\npath\nbodyHash\nts\nnonce`.

import { isTauri } from './index';
import { requestBodyBytes, sha256Hex } from './personKey';

export const PASSKEY_HEADER = 'X-Topics-Passkey';

type Send = (path: string, init?: RequestInit) => Promise<Response>;

interface RegisteredPasskey {
  credentialId: string;
  rpId: string;
}

export type RegisterOutcome = 'registered' | 'refused' | 'unsupported' | 'cancelled' | 'failed';

export function toBase64url(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = '';
  for (const b of view) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  const pad = '='.repeat((4 - (text.length % 4)) % 4);
  const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/') + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0)) as Uint8Array<ArrayBuffer>;
}

function newNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function hasCredentials(): boolean {
  return typeof navigator !== 'undefined' && !!navigator.credentials;
}

let cached: RegisteredPasskey[] | null = null;

/** The passkeys the server knows, read once per page life (and again after a registration). */
async function listPasskeys(send: Send): Promise<RegisteredPasskey[]> {
  if (cached) return cached;
  try {
    const res = await send('/api/person-passkey');
    if (!res.ok) return [];
    const data = (await res.json()) as { passkeys?: RegisteredPasskey[] };
    cached = Array.isArray(data.passkeys) ? data.passkeys : [];
    return cached;
  } catch {
    return [];
  }
}

/** @internal test-only: forgets the cached list. */
export function __resetPasskeyCacheForTests(): void {
  cached = null;
}

/**
 * Registers this device's passkey. The server answers only after the person approved
 * an admin prompt on the Mac (up to 2 minutes), so no short timeout here.
 */
export async function registerPasskey(send: Send): Promise<RegisterOutcome> {
  if (!hasCredentials()) return 'unsupported';
  try {
    const userId = crypto.getRandomValues(new Uint8Array(16));
    const credential = (await navigator.credentials.create({
      publicKey: {
        rp: { id: location.hostname, name: 'Topics' },
        user: { id: userId, name: 'topics', displayName: 'Topics' },
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
        authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'preferred' },
      },
    })) as PublicKeyCredential | null;
    if (!credential) return 'cancelled';
    const response = credential.response as AuthenticatorAttestationResponse;
    const publicKey = response.getPublicKey();
    if (!publicKey) return 'failed';
    const res = await send('/api/person-passkey', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        credentialId: toBase64url(credential.rawId),
        publicKey: toBase64url(publicKey),
        clientDataJSON: toBase64url(response.clientDataJSON),
      }),
    });
    if (res.ok) {
      cached = null;
      return 'registered';
    }
    return res.status === 403 ? 'refused' : 'failed';
  } catch (e) {
    return e instanceof DOMException && e.name === 'NotAllowedError' ? 'cancelled' : 'failed';
  }
}

/** The header value for one request, or null when the person did not complete the assertion. */
export async function passkeyHeader(
  method: string,
  path: string,
  body: Uint8Array,
  allow: RegisteredPasskey[],
): Promise<string | null> {
  if (!hasCredentials() || allow.length === 0) return null;
  try {
    const ts = String(Date.now());
    const nonce = newNonce();
    const payload = `v2\n${method.toUpperCase()}\n${path}\n${await sha256Hex(body)}\n${ts}\n${nonce}`;
    const challenge = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload));
    const got = (await navigator.credentials.get({
      publicKey: {
        challenge,
        rpId: location.hostname,
        userVerification: 'required',
        allowCredentials: allow.map((p) => ({ type: 'public-key' as const, id: fromBase64url(p.credentialId), transports: ['internal' as const] })),
      },
    })) as PublicKeyCredential | null;
    if (!got) return null;
    const r = got.response as AuthenticatorAssertionResponse;
    return [
      ts,
      nonce,
      toBase64url(got.rawId),
      toBase64url(r.authenticatorData),
      toBase64url(r.clientDataJSON),
      toBase64url(r.signature),
    ].join('.');
  } catch {
    return null;
  }
}

async function isPersonOnly(res: Response): Promise<boolean> {
  if (res.status !== 403) return false;
  try {
    return ((await res.clone().json()) as { code?: unknown }).code === 'person_only';
  } catch {
    return false;
  }
}

/**
 * Sends the request; on a 403 `person_only` and with a registered passkey, signs and retries ONCE.
 * Anything else returns the original response untouched.
 */
export async function withPasskeyRetry(path: string, init: RequestInit | undefined, send: Send): Promise<Response> {
  const first = await send(path, init);
  if (isTauri || !hasCredentials() || !(await isPersonOnly(first))) return first;
  const allow = await listPasskeys(send);
  if (allow.length === 0) return first;
  const body = await requestBodyBytes(init);
  if (!body) return first;
  const header = await passkeyHeader(init?.method ?? 'GET', path, body, allow);
  if (!header) return first;
  const headers = new Headers(init?.headers);
  headers.set(PASSKEY_HEADER, header);
  return send(path, { ...init, headers });
}
