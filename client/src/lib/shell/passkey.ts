// Passkey signature for the phone (PWA): the counterpart of the desktop shell key.
//
// Outside Tauri there is no Secure Enclave key held by the shell, so the phone signs
// the writes the server reserves for the person (`person_only`) with a WebAuthn passkey.
// The server contract lives in `server/lib/person-passkey.ts`: the header carries
// `ts.nonce.credentialId.authenticatorData.clientDataJSON.signature` (all base64url) and the
// assertion challenge is base64url(sha256(payload)), payload = `v2\nMETHOD\npath\nbodyHash\nts\nnonce`.

import type { AdminConfirm } from '../../../../shared/command-runs';
import { isTauri } from './index';
import type { GestureInit } from './personGesture';
import { appHoldsRegisteredKey, newNonce, requestBodyBytes, sha256Hex } from './personKey';

export const PASSKEY_HEADER = 'X-Topics-Passkey';

type Send = (path: string, init?: GestureInit) => Promise<Response>;

interface RegisteredPasskey {
  credentialId: string;
  rpId: string;
}

export type PasskeyRegisterOutcome = 'registered' | 'refused' | 'unsupported' | 'cancelled' | 'failed';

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

/** How often, and for how long, the phone asks again while the Mac has not approved yet. */
const MAC_WAIT = { everyMs: 4000, forMs: 120_000 };

let pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** @internal test-only: replaces the pause between two asks to the server. */
export function __setPasskeyPauseForTests(next: ((ms: number) => Promise<void>) | null): void {
  pause = next ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
}

/** The fingerprint the Mac is asked to approve, or null for any other answer. */
async function awaitingApproval(res: Response): Promise<string | null> {
  if (res.status !== 403) return null;
  try {
    const data = (await res.clone().json()) as { code?: unknown; fingerprint?: unknown };
    return data.code === 'awaiting_approval' && typeof data.fingerprint === 'string' ? data.fingerprint : null;
  } catch {
    return null;
  }
}

/**
 * Registers this device's passkey. The person approves it in Topics on the Mac (the fingerprint goes to
 * `onWaiting`, to compare the two screens) and then confirms an admin prompt there, so no short timeout.
 */
export async function registerPasskey(send: Send, onWaiting?: (fingerprint: string) => void): Promise<PasskeyRegisterOutcome> {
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
    const post: RequestInit = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Topics-Action-Origin': 'interface' },
      body: JSON.stringify({
        credentialId: toBase64url(credential.rawId),
        publicKey: toBase64url(publicKey),
        clientDataJSON: toBase64url(response.clientDataJSON),
      }),
    };
    let res = await send('/api/person-passkey', post);
    const deadline = Date.now() + MAC_WAIT.forMs;
    for (let asked = await awaitingApproval(res); asked && Date.now() < deadline; asked = await awaitingApproval(res)) {
      onWaiting?.(asked);
      await pause(MAC_WAIT.everyMs);
      res = await send('/api/person-passkey', post);
    }
    if (res.ok) {
      cached = null;
      return 'registered';
    }
    return res.status === 403 ? 'refused' : 'failed';
  } catch (e) {
    return e instanceof DOMException && e.name === 'NotAllowedError' ? 'cancelled' : 'failed';
  }
}

/** What a passkey signs to run one command as administrator: the Mac service builds the same text. */
export function adminChallengeText({ nonce, cwd, command }: Pick<AdminConfirm, 'nonce' | 'cwd' | 'command'>): string {
  return `topics-admin-run\nv1\n${nonce}\n${cwd}\n${command}`;
}

/** The signature of this device over that command, or null when the person did not give it. */
export async function signAdminRun(asked: AdminConfirm): Promise<{ credentialId: string; authenticatorData: string; clientDataJSON: string; signature: string } | null> {
  if (!hasCredentials()) return null;
  try {
    const challenge = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(adminChallengeText(asked)));
    const got = (await navigator.credentials.get({
      publicKey: {
        challenge,
        rpId: location.hostname,
        userVerification: 'required',
        allowCredentials: asked.credentialIds.map((id) => ({ type: 'public-key' as const, id: fromBase64url(id), transports: ['internal' as const] })),
        timeout: asked.expiresInMs,
      },
    })) as PublicKeyCredential | null;
    if (!got) return null;
    const r = got.response as AuthenticatorAssertionResponse;
    return {
      credentialId: toBase64url(got.rawId),
      authenticatorData: toBase64url(r.authenticatorData),
      clientDataJSON: toBase64url(r.clientDataJSON),
      signature: toBase64url(r.signature),
    };
  } catch {
    return null;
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

/**
 * Would the server take a reserved write from the person on this device, asking at most for a signature this
 * device can give? Read BEFORE a choice that has no server row yet, so the app never shows a level the chat
 * will not get. A server that does not say it means no.
 */
export async function personCanAct(send: Send): Promise<boolean> {
  try {
    const res = await send('/api/person-key', { headers: { 'X-Topics-Action-Origin': 'interface' } });
    const state = (await res.json()) as { enrolled?: boolean; accepted?: boolean };
    if (state.accepted === true) return true;
    if (isTauri) return state.enrolled === true;
    return hasCredentials() && (await listPasskeys(send)).length > 0;
  } catch {
    return false;
  }
}

/**
 * Can this very device give the person's signature? Unlike `personCanAct`, a server that takes the write
 * unsigned is not enough. It asks nothing of the person and makes no key.
 */
export async function deviceCanSign(send: Send): Promise<boolean> {
  if (isTauri) return appHoldsRegisteredKey(send);
  return hasCredentials() && (await listPasskeys(send)).some((p) => p.rpId === location.hostname);
}

/**
 * `first` is a 403 `person_only` to something the person asked for: `apiFetch` decides that (`personGesture.ts`)
 * before loading this file. With a registered passkey, signs and retries ONCE; else gives `first` back untouched.
 */
export async function retryWithPasskey(first: Response, path: string, init: GestureInit | undefined, send: Send): Promise<Response> {
  if (!hasCredentials()) return first;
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
