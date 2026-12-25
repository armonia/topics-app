/**
 * The person approves a key before it is installed (card b08e24b5), and a new passkey of the phone from
 * the Mac app, the same way round (card 3da05471).
 *
 * Where the public key is anchored in a root-owned file (macOS), registering one, or replacing one without
 * the old key's signature, needs the person's say-so from a channel a process of the user cannot fake: the
 * phone, which signs the approval with its passkey (a cookie proves nothing). The phone approves a
 * FINGERPRINT, so an agent that posts its own key gets a request on the phone for that fingerprint and an
 * approval of another one never covers it. An approval is used once and expires.
 */
const APPROVAL_TTL_MS = 10 * 60_000;
const ANNOUNCE_EVERY_MS = 15_000;

const approved = new Map<string, number>();
let lastAnnounced = 0;

/** The person said yes to this fingerprint. */
export function approvePersonKey(fingerprint: string, now: number = Date.now()): void {
  approved.set(fingerprint, now + APPROVAL_TTL_MS);
}

/** True once for an approved fingerprint; spends it. */
export function consumePersonKeyApproval(fingerprint: string, now: number = Date.now()): boolean {
  const until = approved.get(fingerprint);
  approved.delete(fingerprint);
  return until !== undefined && now <= until;
}

/** True when a new request for approval may go out (a burst of posts is one notice). */
export function mayAnnounceEnrollRequest(now: number = Date.now()): boolean {
  if (now - lastAnnounced < ANNOUNCE_EVERY_MS) return false;
  lastAnnounced = now;
  return true;
}

type EnrollRequestListener = (fingerprint: string, kind?: "passkey") => void;
let enrollRequestListener: EnrollRequestListener | null = null;
/** The server wires its broadcast here once: a request for approval goes out through it. */
export function onEnrollRequest(next: EnrollRequestListener | null): void { enrollRequestListener = next; }
export function announceEnrollRequest(fingerprint: string, kind?: "passkey"): void {
  try { enrollRequestListener?.(fingerprint, kind); } catch { /* a dead socket never blocks a check */ }
}

/** @internal test-only reset */
export function resetPersonKeyApprovalForTests(): void { approved.clear(); lastAnnounced = 0; }
