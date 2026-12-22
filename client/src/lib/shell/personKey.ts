// The person's signature on the requests that change things (card 023cba88, v2).
//
// The desktop shell holds the private key (Rust: `person_key.rs`): in the Secure
// Enclave on macOS (P-256, Touch ID at every signature), in the keychain elsewhere (Ed25519). Every write to the data server carries a signature over
// `v2 / METHOD / path+query / sha256(body) / timestamp / nonce`, which the
// server checks against the PUBLIC key registered once. An agent that runs on
// this machine can add the interface mark to a curl, but it cannot read the key
// out of the keychain through the app, so it cannot sign.
//
// The page computes what it can see (path with query, hash of the body bytes);
// Rust adds the timestamp and a fresh nonce and signs. On macOS every signature
// asks for Touch ID, under a prompt line the page writes (`promptReason`): what is
// being signed, method and pathname only, never the query or the body.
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

/** Longest line the Touch ID prompt gets: the shell cuts it there too. */
const PROMPT_REASON_MAX = 80;

/** One clean line of at most `PROMPT_REASON_MAX` characters for the Touch ID prompt. */
export function promptReason(text: string): string {
  const line = text.replace(/\p{Cc}+/gu, ' ').replace(/\s+/g, ' ').trim();
  return line.length > PROMPT_REASON_MAX ? line.slice(0, PROMPT_REASON_MAX) : line;
}

/**
 * The header a write must carry, or null when the shell cannot sign.
 * `path` is the pathname plus the query, exactly as the server sees it. The prompt names the
 * pathname alone: a query can carry a token, and the prompt is shown on screen.
 */
export async function personSignatureHeader(method: string, path: string, body: Uint8Array): Promise<string | null> {
  try {
    const upper = method.toUpperCase();
    const bodyHash = await sha256Hex(body);
    const reason = promptReason(`Topics: approve ${upper} ${path.split('?')[0]}`);
    const signed = await tauriInvoke<string>('person_sign', { method: upper, path, bodyHash, reason });
    return typeof signed === 'string' && signed.split('.').length === 3 ? signed : null;
  } catch {
    return null;
  }
}

/** First 16 hex of sha256 over the raw key bytes: the fingerprint the server and the phone show. */
export async function keyFingerprint(publicKeyBase64: string): Promise<string> {
  const raw = Uint8Array.from(atob(publicKeyBase64.trim()), (c) => c.charCodeAt(0));
  return (await sha256Hex(raw)).slice(0, 16);
}

/** 16 random bytes as 32 lower-case hex characters. */
export function newNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The current key's proof that the person replaces it with `publicKey`: `<ts>.<nonce>.<signature>`
 * over `enroll\n<publicKey>\n<ts>\n<nonce>`, the shell signing. Null when the shell cannot sign
 * (an older shell, no key, a refused Touch ID).
 */
export async function replaceSignature(publicKey: string, fingerprint: string, now: number = Date.now()): Promise<string | null> {
  const ts = Math.trunc(now);
  const nonce = newNonce();
  try {
    const signature = await tauriInvoke<string>('person_sign_enroll', {
      publicKey: publicKey.trim(),
      ts,
      nonce,
      reason: promptReason(`Topics: register key ${fingerprint}`),
    });
    return typeof signature === 'string' && signature ? `${ts}.${nonce}.${signature}` : null;
  } catch {
    return null;
  }
}

/** What `enrollPersonKey` needs to reach the server: `apiFetch`, injected so this file stays below `net.ts`. */
type Send = (path: string, init?: RequestInit) => Promise<Response>;

/**
 * Why the server did not take this app's key, and the fingerprint of the key being registered:
 * `code` = it wants the code from the owner's verified channel, `no_channel` = it would, and none is
 * configured, `phone` = it waits for the paired phone to approve the fingerprint (macOS), `phone_expired`
 * = the wait for the phone ran out and the person may start it again, `first_key` = an action asked for
 * the signature and no key was ever registered (no fingerprint yet: '').
 */
export type EnrollNeed = { kind: 'code' | 'no_channel' | 'phone' | 'phone_expired' | 'first_key'; fingerprint: string } | null;

let enrollNeed: EnrollNeed = null;
const needListeners = new Set<(need: EnrollNeed) => void>();

function setEnrollNeed(next: EnrollNeed): void {
  if (next?.kind === enrollNeed?.kind && next?.fingerprint === enrollNeed?.fingerprint) return;
  enrollNeed = next;
  for (const listener of needListeners) listener(next);
}

/** What the alarm shows about enrolment: the current need, and a subscription to its changes. */
export function subscribeEnrollNeed(listener: (need: EnrollNeed) => void): () => void {
  needListeners.add(listener);
  listener(enrollNeed);
  return () => {
    needListeners.delete(listener);
  };
}

/** How long "Not now" holds in this window: a refused action does not bring the proposal back before. */
export const NOT_NOW_MS = 10 * 60_000;
let notNowUntil = 0;

/** The person puts off the proposal. The refused actions keep their own message meanwhile. */
export function dismissEnrollNeed(): void {
  notNowUntil = Date.now() + NOT_NOW_MS;
  setEnrollNeed(null);
}

const JSON_MARKED = { 'Content-Type': 'application/json', 'X-Topics-Action-Origin': 'interface' };

/** How often, and for how long, the app asks again while the phone has not approved yet. */
export const PHONE_WAIT = { everyMs: 4000, forMs: 120_000 };

/** The test seam for the wait between two asks. */
let pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** @internal test-only: replaces the pause between two asks to the server. */
export function __setEnrollPauseForTests(next: ((ms: number) => Promise<void>) | null): void {
  pause = next ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
}

/**
 * A P-256 key (64 raw bytes) comes only from the Secure Enclave helper, which exists only on macOS: there the
 * server anchors the key behind the paired phone, so a refusal means "wait for the phone", never "send a code".
 */
function isSecureEnclaveKey(publicKey: string): boolean {
  try {
    return atob(publicKey.trim()).length === 64;
  } catch {
    return false;
  }
}

/**
 * Whether the server holds a registered key. It may still be starting: null when it never said within the wait.
 * One pause is both the deadline of an attempt and the gap before the next: a server that takes the connection
 * and never answers must not hold the wait open, or the alarm behind it would never show.
 */
async function serverHoldsKey(send: Send): Promise<boolean | null> {
  for (let asked = 0; asked * PHONE_WAIT.everyMs < PHONE_WAIT.forMs; asked++) {
    const turn = pause(PHONE_WAIT.everyMs);
    const answer = await Promise.race([
      send('/api/person-key').then((r) => r.json() as Promise<{ enrolled?: unknown }>).catch(() => null),
      turn.then(() => null),
    ]);
    if (typeof answer?.enrolled === 'boolean') return answer.enrolled;
    await turn;
  }
  return null;
}

/**
 * True when no key was ever registered: this app has none AND the server says it has none. The shell alone
 * cannot tell: on macOS its `missing` means only "no key on this Mac", which is an alarm when the server still
 * trusts one, and a plain fresh install when it does not. A silent server is not a "none": the alarm stays.
 */
export async function neverEnrolled(send: Send, status: PersonKeyStatus | null): Promise<boolean> {
  return status?.state === 'missing' && (await serverHoldsKey(send)) === false;
}

/** At start: registers the key this app has. A first key is not made here, it waits for `proposeFirstKey`. */
export async function enrollAtStart(send: Send): Promise<boolean> {
  if (await neverEnrolled(send, await readPersonKeyStatus())) return false;
  return enrollPersonKey(send);
}

/** An action was refused for want of a signature: when no key was ever registered, offers to register one. */
export async function proposeFirstKey(send: Send): Promise<void> {
  const never = await neverEnrolled(send, await readPersonKeyStatus());
  // Read after the wait: a "Not now" pressed meanwhile counts too.
  if (never && !enrollNeed && Date.now() >= notNowUntil) setEnrollNeed({ kind: 'first_key', fingerprint: '' });
}

let phoneWait: Promise<boolean> | null = null;

/** Posts the key again every few seconds until the server takes it or the wait runs out. One wait at a time. */
function waitForPhone(send: Send, body: string, fingerprint: string): Promise<boolean> {
  if (phoneWait) return phoneWait;
  setEnrollNeed({ kind: 'phone', fingerprint });
  phoneWait = (async () => {
    const deadline = Date.now() + PHONE_WAIT.forMs;
    try {
      while (Date.now() < deadline) {
        await pause(PHONE_WAIT.everyMs);
        const res = await send('/api/person-key', { method: 'POST', headers: JSON_MARKED, body }).catch(() => null);
        if (res?.ok) {
          setEnrollNeed(null);
          return true;
        }
        // Anything but "not approved yet" ends the wait: the server will not change its mind by being asked.
        if (res && res.status !== 403) break;
      }
      setEnrollNeed({ kind: 'phone_expired', fingerprint });
      return false;
    } finally {
      phoneWait = null;
    }
  })();
  return phoneWait;
}

/**
 * Registers the app's public key with the server. Safe to call at every start: the key the server already
 * holds answers ok. When the server holds ANOTHER key, the shell is first asked (not for a Secure Enclave key) for the current key's
 * replacement signature (`replaceSignature`). Without it the server refuses (403) until the person approves:
 * on macOS from the paired phone, which sees the fingerprint while the app asks again every few seconds for
 * up to two minutes; elsewhere with the code from the owner's verified channel (`requestPersonKeyCode`, then
 * `code` here). The refusal is published to `subscribeEnrollNeed`. Returns whether the server holds this
 * app's key afterwards.
 */
export async function enrollPersonKey(send: Send, code?: string): Promise<boolean> {
  let publicKey: string;
  try {
    publicKey = await tauriInvoke<string>('person_public_key');
  } catch {
    return false;
  }
  if (typeof publicKey !== 'string' || !publicKey) return false;
  try {
    const fingerprint = await keyFingerprint(publicKey);
    const status = await send('/api/person-key')
      .then((r) => r.json() as Promise<{ enrolled?: boolean; fingerprint?: string | null; codeChannel?: boolean }>)
      .catch(() => null);
    if (status?.enrolled && status.fingerprint === fingerprint) {
      setEnrollNeed(null);
      return true;
    }
    // Only a different registered key can be replaced by a signature: a first key has nothing to sign with.
    // The Secure Enclave holds one key per Mac, the new one, so there the old key cannot sign and a Touch ID
    // prompt would be asked for nothing: the phone approves instead.
    const secureEnclave = isSecureEnclaveKey(publicKey);
    const proof = status?.enrolled && !code && !secureEnclave ? await replaceSignature(publicKey, fingerprint) : null;
    const payload: Record<string, string> = { publicKey };
    if (proof) payload.replaceSignature = proof;
    if (code) payload.code = code;
    const res = await send('/api/person-key', { method: 'POST', headers: JSON_MARKED, body: JSON.stringify(payload) });
    if (res.ok) {
      setEnrollNeed(null);
      return true;
    }
    if (res.status !== 403) return false;
    if (secureEnclave) return waitForPhone(send, JSON.stringify({ publicKey }), fingerprint);
    setEnrollNeed({ kind: status?.codeChannel ? 'code' : 'no_channel', fingerprint });
    return false;
  } catch {
    return false;
  }
}

/** Asks the server to send a one-time code on the owner's verified channel. True when it was sent. */
export async function requestPersonKeyCode(send: Send): Promise<boolean> {
  try {
    return (await send('/api/person-key/code', { method: 'POST', headers: JSON_MARKED, body: '{}' })).ok;
  } catch {
    return false;
  }
}

/** The paired phone's yes to a fingerprint the app is registering. True when the server took it. */
export async function approvePersonKey(send: Send, fingerprint: string): Promise<boolean> {
  try {
    const res = await send('/api/person-key/approve', { method: 'POST', headers: JSON_MARKED, body: JSON.stringify({ fingerprint }) });
    return res.ok;
  } catch {
    return false;
  }
}
