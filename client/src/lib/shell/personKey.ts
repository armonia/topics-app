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

/**
 * The person closed the offer or the registration. A wait for the phone stops asking, and nothing comes back by
 * itself. The refused actions keep their own message meanwhile.
 */
export function dismissEnrollNeed(): void {
  notNowUntil = Date.now() + NOT_NOW_MS;
  enrollRun += 1;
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

/** What the server says of the key it holds. */
interface ServerKey {
  enrolled: boolean;
  fingerprint: string | null;
  codeChannel: boolean;
}

/**
 * Asks the server which key it holds. It may still be starting: null when it never said within `attempts` turns.
 * One pause is both the deadline of an attempt and the gap before the next: a server that takes the connection
 * and never answers must not hold the wait open, or the alarm behind it would never show.
 */
async function askServerKey(send: Send, attempts = PHONE_WAIT.forMs / PHONE_WAIT.everyMs): Promise<ServerKey | null> {
  for (let asked = 0; asked < attempts; asked++) {
    const turn = pause(PHONE_WAIT.everyMs);
    const answer = await Promise.race([
      send('/api/person-key').then((r) => r.json() as Promise<Partial<ServerKey>>).catch(() => null),
      turn.then(() => null),
    ]);
    if (typeof answer?.enrolled === 'boolean') {
      return { enrolled: answer.enrolled, fingerprint: answer.fingerprint ?? null, codeChannel: answer.codeChannel === true };
    }
    if (asked + 1 < attempts) await turn;
  }
  return null;
}

/** The app's public key, or null. On macOS this MAKES the key when there is none: only after a gesture, or when it exists. */
async function readPublicKey(): Promise<string | null> {
  try {
    const key = await tauriInvoke<string>('person_public_key');
    return typeof key === 'string' && key ? key : null;
  } catch {
    return null;
  }
}

/** What is wrong with the signing key: the server trusts one this app lacks, another one, or the key cannot be read. */
export type KeyAlarm = Exclude<PersonKeyStatus['state'], 'ok'>;

/**
 * The verdict at start. It asks nothing of anybody: no key is made, no phone is called, no code is sent.
 *
 * A server with NO key is never an alarm, whether this app has a key or not: nothing was lost, the registration
 * was never finished, and it waits for the person's gesture. The shell cannot tell on its own (on macOS it only
 * knows "a key is here" or not), so the server is asked. When it never answers, a missing key stays an alarm.
 *
 * The one write is off macOS: a first software key that nobody has to approve registers itself, as before.
 */
export async function checkKeyAtStart(send: Send, retry = false): Promise<KeyAlarm | null> {
  const status = await readPersonKeyStatus(retry);
  if (!status) return null;
  if (status.state === 'keychain_error' || status.state === 'mismatch') return status.state;
  const server = await askServerKey(send);
  if (status.state === 'missing') return server && !server.enrolled ? null : 'missing';
  const publicKey = server && (await readPublicKey());
  if (!server || !publicKey) return null;
  if (server.enrolled) return server.fingerprint === (await keyFingerprint(publicKey)) ? null : 'mismatch';
  if (!server.codeChannel && !isSecureEnclaveKey(publicKey)) await enrollPersonKey(send);
  return null;
}

/** Is the key the server trusts the one this app holds? It makes no key: a missing one is a no. */
export async function appHoldsRegisteredKey(send: Send): Promise<boolean> {
  const server = await askServerKey(send, 1);
  if (!server?.enrolled || (await readPersonKeyStatus())?.state !== 'ok') return false;
  const publicKey = await readPublicKey();
  return !!publicKey && server.fingerprint === (await keyFingerprint(publicKey));
}

/**
 * An action was refused for want of a signature. When the server holds no key at all, a signature would be
 * refused too: offers to register one (not while "Not now" holds) and answers true, so nobody is asked for a
 * Touch ID that cannot help.
 */
export async function offerFirstKey(send: Send): Promise<boolean> {
  const server = await askServerKey(send, 1);
  if (!server || server.enrolled) return false;
  if (!enrollNeed && Date.now() >= notNowUntil) setEnrollNeed({ kind: 'first_key', fingerprint: '' });
  return true;
}

/**
 * The attempt that is alive. Each registration takes the next number when it STARTS, and a close takes one too:
 * an attempt that finds another number after an await is over. It sends nothing more and tells the page nothing.
 */
let enrollRun = 0;

/** Posts the key again every few seconds until the server takes it, the wait runs out or the attempt is over. */
async function waitForPhone(send: Send, body: string, fingerprint: string, run: number): Promise<boolean> {
  setEnrollNeed({ kind: 'phone', fingerprint });
  const deadline = Date.now() + PHONE_WAIT.forMs;
  while (Date.now() < deadline) {
    await pause(PHONE_WAIT.everyMs);
    if (run !== enrollRun) return false;
    const res = await send('/api/person-key', { method: 'POST', headers: JSON_MARKED, body }).catch(() => null);
    if (run !== enrollRun) return res?.ok === true;
    if (res?.ok) {
      setEnrollNeed(null);
      return true;
    }
    // Anything but "not approved yet" ends the wait: the server will not change its mind by being asked.
    if (res && res.status !== 403) break;
  }
  setEnrollNeed({ kind: 'phone_expired', fingerprint });
  return false;
}

/** The offer has no reason left once a key is registered, from another window or another device. */
export async function dropOfferIfRegistered(send: Send): Promise<void> {
  if (enrollNeed?.kind !== 'first_key') return;
  const server = await askServerKey(send, 1);
  if (server?.enrolled && enrollNeed?.kind === 'first_key') setEnrollNeed(null);
}

/**
 * Registers the app's public key with the server, on the person's gesture. The key the server already holds
 * answers ok. When the server holds ANOTHER key, the shell is first asked (not for a Secure Enclave key) for the current key's
 * replacement signature (`replaceSignature`). Without it the server refuses (403) until the person approves:
 * on macOS from the paired phone, which sees the fingerprint while the app asks again every few seconds for
 * up to two minutes; elsewhere with the code from the owner's verified channel (`requestPersonKeyCode`, then
 * `code` here). The refusal is published to `subscribeEnrollNeed`. Returns whether the server holds this
 * app's key afterwards, also when the person closed while the accepted request was in flight.
 */
export async function enrollPersonKey(send: Send, code?: string): Promise<boolean> {
  const run = ++enrollRun;
  if (!code) setEnrollNeed(null); // a new attempt starts clean of how the last one ended
  const publicKey = await readPublicKey();
  if (!publicKey || run !== enrollRun) return false;
  try {
    const fingerprint = await keyFingerprint(publicKey);
    const status = await send('/api/person-key')
      .then((r) => r.json() as Promise<{ enrolled?: boolean; fingerprint?: string | null; codeChannel?: boolean }>)
      .catch(() => null);
    if (status?.enrolled && status.fingerprint === fingerprint) {
      if (run === enrollRun) setEnrollNeed(null);
      return true;
    }
    if (run !== enrollRun) return false;
    // Only a different registered key can be replaced by a signature: a first key has nothing to sign with.
    // The Secure Enclave holds one key per Mac, the new one, so there the old key cannot sign and a Touch ID
    // prompt would be asked for nothing: the phone approves instead.
    const secureEnclave = isSecureEnclaveKey(publicKey);
    const proof = status?.enrolled && !code && !secureEnclave ? await replaceSignature(publicKey, fingerprint) : null;
    if (run !== enrollRun) return false;
    const payload: Record<string, string> = { publicKey };
    if (proof) payload.replaceSignature = proof;
    if (code) payload.code = code;
    const res = await send('/api/person-key', { method: 'POST', headers: JSON_MARKED, body: JSON.stringify(payload) });
    if (run !== enrollRun) return res.ok;
    if (res.ok) {
      setEnrollNeed(null);
      return true;
    }
    if (res.status !== 403) return false;
    if (secureEnclave) return await waitForPhone(send, JSON.stringify({ publicKey }), fingerprint, run);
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

/**
 * The person's yes to a fingerprint: the phone's to the key of the Mac, the Mac's to a passkey of the phone.
 * The server answers `person_only` first, so the write goes out signed. True when the server took it.
 */
export async function approvePersonKey(send: Send, fingerprint: string, kind?: 'passkey'): Promise<boolean> {
  try {
    const path = kind === 'passkey' ? '/api/person-passkey/approve' : '/api/person-key/approve';
    // Kept in a variable: a `RequestInit` literal may not name `personGesture`, which lets the refusal ask for the signature.
    const init = { method: 'POST', headers: JSON_MARKED, body: JSON.stringify({ fingerprint }), personGesture: true as const };
    const res = await send(path, init);
    return res.ok;
  } catch {
    return false;
  }
}
