/**
 * How long an opening chat has been waiting (CHAT-OPENWAIT-01).
 *
 * The rows that announce a loading chat are for the one that is late. Shown at
 * once they flashed for a tenth of a second before a chat that was ready anyway,
 * and that flash is what the person noticed of the opening.
 *
 * 600 ms, from what was measured in the desktop app (30/12/2026), opening to
 * messages: 184 to 259 ms on a Mac at rest, 297 to 527 on one at half speed.
 *
 * The clock belongs to the CHAT, not to who draws the rows: they are drawn first
 * while its code arrives (`ChatOpening`), then by its list. Two clocks would make
 * a slow chat wait twice.
 */
export const LOADING_ROWS_AFTER_MS = 600;

/** Between the one that lets go and the one that takes over. Later is another opening. */
const HANDOFF_MS = 100;

interface Wait { since: number; left: number | null }
const waits = new Map<string, Wait>();

/** The rows of `chat` begin to wait, or go on waiting: ms before they may show. */
export function beginWait(chat: string, now = performance.now()): number {
  const last = waits.get(chat);
  const goesOn = last && (last.left === null || now - last.left <= HANDOFF_MS);
  const since = goesOn ? last.since : now;
  waits.set(chat, { since, left: null });
  return Math.max(0, Math.round(LOADING_ROWS_AFTER_MS - (now - since)));
}

/** The rows of `chat` are gone. */
export function endWait(chat: string, now = performance.now()): void {
  for (const [id, wait] of waits) if (wait.left !== null && now - wait.left > HANDOFF_MS) waits.delete(id);
  const wait = waits.get(chat);
  if (wait) wait.left = now;
}
