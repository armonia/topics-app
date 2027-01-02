import { subscribeLifecycle } from '../lib/wsFrameBus';

/**
 * What reached this window of a live turn, set beside the history read while it runs.
 *
 * The answer of `/api/history` is a photograph of the row taken some time before it arrives: after a restart it
 * stopped at piece 9 while piece 25 was on screen. The merge compared it with the bubble of the same id, but the
 * bubble could still carry its local name, or begin differently for one piece sent twice; the older copy then
 * replaced it, and the pieces between left the screen until a reload. So the pieces are kept here, in order.
 */
export interface LiveTurnText {
  /** The row these pieces belong to, when a frame named it: they say nothing about another one. */
  rowId?: string;
  /** The turn as the frames told it, when one of them said where it stood: a start, a replay, a catch-up. */
  whole?: string;
  /** The pieces that came while the read was in flight. */
  since: string[];
  /** A tool or some reasoning came while the read was in flight: the text alone does not tell it all. */
  more: boolean;
}

const wholes = new Map<string, { rowId?: string; text: string }>();
const reads = new Map<string, LiveTurnText>();
/** What a history put on screen beyond the frames heard so far: the pieces up to there are on their way, again. */
const aheads = new Map<string, string>();
/** The reasoning of a turn is a text of its own, kept under a name of its own. */
export const thoughtsOf = (sessionKey: string): string => `${sessionKey}\n`;

/** The chats whose live turn was pieced together here: read again from the server when it ends. */
export const rereadAtEnd = new Set<string>();

export function beginRead(sessionKey: string): void {
  reads.set(sessionKey, { since: [], more: false });
}

/** What came during the read of `rowId`, if it is about that row: a read can land after the NEXT turn has begun. */
export function endRead(sessionKey: string, rowId?: string): LiveTurnText | undefined {
  const read = reads.get(sessionKey);
  reads.delete(sessionKey);
  if (!read) return undefined;
  const kept = wholes.get(sessionKey);
  const live = { ...read, rowId: read.rowId ?? kept?.rowId, whole: kept?.text ?? read.whole };
  return rowId && live.rowId && live.rowId !== rowId ? undefined : live;
}

/** Keeps a piece, and returns what of it is still to be drawn: nothing, when a history already showed it. */
export function notePiece(sessionKey: string, text: string, rowId?: string): string {
  const kept = wholes.get(sessionKey);
  const read = reads.get(sessionKey);
  const known = read?.rowId ?? kept?.rowId;
  // Another turn, and its start was not heard here.
  if (rowId && known && known !== rowId) {
    wholes.delete(sessionKey);
    aheads.delete(sessionKey);
    if (read) reads.set(sessionKey, { rowId, since: [text], more: false });
    return text;
  }
  if (kept) kept.text += text;
  if (read) {
    read.since.push(text);
    read.rowId ??= rowId;
  }
  const ahead = aheads.get(sessionKey);
  if (!kept || ahead === undefined) return text;
  if (ahead.length > kept.text.length && ahead.startsWith(kept.text)) return '';
  aheads.delete(sessionKey);
  if (kept.text.startsWith(ahead)) return kept.text.slice(ahead.length);
  // Not the same words after all: drawn as it comes, and the row read again at the end.
  rereadAtEnd.add(sessionKey.trimEnd());
  return text;
}

/**
 * What a history read put on screen. After a restart the bubble is emptied and the turn told again from its first
 * word; a history landing in between shows ten pieces, and the same ten, told again, were written under them.
 */
export function noteShown(sessionKey: string, shown: string): void {
  const kept = wholes.get(sessionKey);
  if (kept && shown.length > kept.text.length && shown.startsWith(kept.text)) aheads.set(sessionKey, shown);
}

export function noteMore(sessionKey: string): void {
  const read = reads.get(sessionKey);
  if (read) read.more = true;
}

/** From here on the turn goes on from `text`: what came before is in it, or is about to come again. */
export function noteWholeText(sessionKey: string, text: string, rowId?: string): void {
  wholes.set(sessionKey, { rowId, text });
  aheads.delete(sessionKey);
  if (reads.has(sessionKey)) reads.set(sessionKey, { rowId, since: [], more: false });
}

/**
 * The stored answer, heard as the turn closes, beside what its frames told here. They differ when the server sent
 * some pieces twice at a reconnect: nothing is missing then, and the doubles would stay until a reload.
 */
export function noteStored(sessionKey: string, stored: string): void {
  const whole = wholes.get(sessionKey)?.text;
  const bare = (text: string) => text.replace(/\s+/g, '');
  if (whole && stored && bare(whole) !== bare(stored)) rereadAtEnd.add(sessionKey);
}

/** The turn is over: nothing more to carry on, except for a read already in flight. */
export function forgetWhole(sessionKey: string): void {
  const read = reads.get(sessionKey);
  const kept = wholes.get(sessionKey);
  if (read && kept) Object.assign(read, { whole: kept.text, rowId: read.rowId ?? kept.rowId });
  wholes.delete(sessionKey);
  aheads.delete(sessionKey);
}

// Frames may be missing from here to the next catch-up or replay, which says again where the turn stands.
subscribeLifecycle((event) => { if (event === 'close') { wholes.clear(); aheads.clear(); } });

/**
 * `text` and the pieces it does not hold yet. It holds the first ones when it ends with them: the longest such run
 * counts, so a piece that is there is not written twice.
 */
export function carriedOn(text: string, pieces: readonly string[]): string {
  let run = '';
  let held = 0;
  for (let i = 0; i < pieces.length && run.length <= text.length; i++) {
    run += pieces[i];
    if (text.endsWith(run)) held = i + 1;
  }
  return text + pieces.slice(held).join('');
}

/** Fewer characters than these in common are a coincidence, not the same place in the answer. */
const SAME_PLACE = 16;

/**
 * `read`, and what `shown` has after the place where `read` ends. The place is looked for by the END of `read`, never
 * by its beginning: a piece drawn twice, or missing, further up does not hide it. Not found: `read` as it is.
 */
export function pastTheEndOf(read: string, shown: string): string {
  if (!read || shown.length <= read.length) return read;
  if (shown.startsWith(read)) return shown;
  if (read.length < SAME_PLACE) return read;
  let size = SAME_PLACE;
  let at = shown.lastIndexOf(read.slice(-size));
  if (at < 0) return read;
  // Words said more than once: the longest match is the place.
  for (let wider = size * 2; wider <= read.length; wider *= 2) {
    const found = shown.lastIndexOf(read.slice(-wider));
    if (found < 0) break;
    at = found;
    size = wider;
  }
  return read + shown.slice(at + size);
}
