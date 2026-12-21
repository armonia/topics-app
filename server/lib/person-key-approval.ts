/**
 * The paired phone approves a key before it is installed (card b08e24b5).
 *
 * Where the public key is anchored in a root-owned file (macOS), registering one, or replacing one without
 * the old key's signature, needs the person's say-so from a channel a process of the user cannot fake: the
 * phone the owner paired, whose cookie the server already recognises as the person. The phone approves a
 * FINGERPRINT, so an agent that posts its own key gets a request on the phone for that fingerprint and an
 * approval of another one never covers it. An approval is used once and expires.
 */
const APPROVAL_TTL_MS = 10 * 60_000;
const ANNOUNCE_EVERY_MS = 15_000;

const approved = new Map<string, number>();
let lastAnnounced = 0;

/** The phone said yes to this fingerprint. */
export function approvePersonKey(fingerprint: string, now: number = Date.now()): void {
  approved.set(fingerprint, now + APPROVAL_TTL_MS);
}

/** True once for an approved fingerprint; spends it. */
export function consumePersonKeyApproval(fingerprint: string, now: number = Date.now()): boolean {
  const until = approved.get(fingerprint);
  approved.delete(fingerprint);
  return until !== undefined && now <= until;
}

/** True when a new request to the phone may go out (a burst of posts is one notice). */
export function mayAnnounceEnrollRequest(now: number = Date.now()): boolean {
  if (now - lastAnnounced < ANNOUNCE_EVERY_MS) return false;
  lastAnnounced = now;
  return true;
}

let enrollRequestListener: ((fingerprint: string) => void) | null = null;
/** The server wires its broadcast here once: a request for the phone goes out through it. */
export function onEnrollRequest(next: ((fingerprint: string) => void) | null): void { enrollRequestListener = next; }
export function announceEnrollRequest(fingerprint: string): void {
  try { enrollRequestListener?.(fingerprint); } catch { /* a dead socket never blocks a check */ }
}

/** @internal test-only reset */
export function resetPersonKeyApprovalForTests(): void { approved.clear(); lastAnnounced = 0; }
