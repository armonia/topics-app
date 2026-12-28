/**
 * The messages of a chat that wait for a turn.
 *
 * Whoever cannot start now (queued until idle, not read by the running turn,
 * held under the machine ceiling) is listed here. The next turn that opens on
 * the chat takes the whole list: one row each, in order of arrival, and one
 * request to the model. Each keeps sending itself by its own key, and finds its
 * row already stored. The Rust twin is `server-chat-api/src/intake/waiting.rs`.
 */

export interface WaitingMessage {
  /** The id the sender asks `GET /api/chat/steer` about. */
  id: string;
  /** Its row is stored under this key, so sending it again stores nothing. */
  key: string;
  text: string;
  author: unknown;
  /** Who sent it (`route`, `cards`, `byPerson`), as worked out when it arrived. */
  sender: { route?: unknown; cards?: unknown; byPerson?: boolean };
  /** The fields of its request: the row's marks and the turn's options. */
  body: Record<string, unknown>;
}

const lines = new Map<string, WaitingMessage[]>();

/** Who sent it, for a sender that resends without a key. */
const from = (author: unknown, sender: WaitingMessage["sender"]) => JSON.stringify([author ?? null, sender.route ?? null]);

/** The same message already in line: the same key, or the same sender and text. */
export function findWaiting(sessionKey: string, key: string | null, text: string, author: unknown, sender: WaitingMessage["sender"]): WaitingMessage | undefined {
  return lines.get(sessionKey)?.find((w) => (key !== null ? w.key === key : w.text === text && from(w.author, w.sender) === from(author, sender)));
}

export function isWaiting(sessionKey: string, key: string): boolean {
  return lines.get(sessionKey)?.some((w) => w.key === key) === true;
}

/** At the back of the line. A key already there keeps its place. */
export function joinLine(sessionKey: string, waiting: WaitingMessage): void {
  if (!isWaiting(sessionKey, waiting.key)) lines.set(sessionKey, [...(lines.get(sessionKey) ?? []), waiting]);
}

export function leaveLine(sessionKey: string, key: string): void {
  const left = (lines.get(sessionKey) ?? []).filter((w) => w.key !== key);
  if (left.length > 0) lines.set(sessionKey, left); else lines.delete(sessionKey);
}

/** May the turn that `body` asks for carry this message too? */
function ridesWith(waiting: WaitingMessage, body: Record<string, unknown>): boolean {
  return ["model", "provider"].every((name) => {
    const asked = waiting.body[name];
    return typeof asked !== "string" || !asked.trim() || asked === body[name];
  });
}

/** Takes out of the line what the turn of `body` carries: those that arrived before `own` (its sender's key) and after. */
export function takeLine(sessionKey: string, own: string | null, body: Record<string, unknown>): { before: WaitingMessage[]; after: WaitingMessage[] } {
  const before: WaitingMessage[] = [];
  const after: WaitingMessage[] = [];
  const left: WaitingMessage[] = [];
  let passedOwn = false;
  for (const waiting of lines.get(sessionKey) ?? []) {
    if (waiting.key === own) passedOwn = true;
    else if (!ridesWith(waiting, body)) left.push(waiting);
    else (passedOwn ? after : before).push(waiting);
  }
  if (left.length > 0) lines.set(sessionKey, left); else lines.delete(sessionKey);
  return { before, after };
}

/** @internal Test seam: what a restart forgets. */
export function forgetWaitingMessages(): void {
  lines.clear();
}
