/**
 * WHERE A BROKER SESSION STANDS IN ITS STORE, and the two rules that keep that
 * place honest (T18, T19).
 *
 * The ai-bridge daemon keeps each child's output in an append-only store and
 * sends it to us in `data` frames addressed by offset. The provider folds them
 * synchronously and moves `consumedOffset` past them. Two things happen around
 * that cursor that the provider used to get wrong:
 *
 *  - a re-attach replays from the cursor it was SENT with, so frames already in
 *    flight arrive twice (`admitFrame`);
 *  - the child exits while we are detached: its `exit` is a broadcast and
 *    reaches us anyway, but the bytes it wrote after the cut were never sent to
 *    us (`closeAfterTail`).
 *
 * Kept out of `claude-code.ts` because they are rules about offsets, not about
 * the turn, and that file sits at its size ceiling (`check-bloat`).
 */

/** The fields of a broker `PersistentProcess` these rules read and move. */
export interface BrokerCursor {
  sessionKey: string;
  consumedOffset: number;
  alive: boolean;
  /** The reattach's muted scan: it folds nothing visible, so a repeat costs nothing. */
  replayMute?: boolean;
  /** The one rewind we asked for, below the cursor: see `admitFrame`. */
  rewindFrom?: number;
  /** A rewind given up before it landed (`abandonRewind`): the live frames it dropped are owed, from the cursor on. */
  rewindLost?: boolean;
  aborting?: boolean;
  stoppedExit?: unknown;
  attachPending?: boolean;
  /** A scan cut short left the cursor inside the history: the next re-attach is live (`resyncNow`), unless a frame folds first (`admitFrame`). */
  reattachLive?: boolean;
  /** The tail being fetched by `closeAfterTail`, until the turn is closed. */
  exitTail?: Promise<void>;
  /** The rewind in flight (`rewind`), settled once its replay is folded. */
  rewinding?: Promise<void>;
}

/**
 * A BYTE IS FOLDED ONCE. Which part of a `data` frame may be folded, or null
 * for none of it.
 *
 * A re-attach replays from the cursor it was SENT with, and frames the daemon
 * had already written to the socket before it read that `attach` arrive first:
 * the replay then repeats them, and folding them again doubled the deltas on
 * screen (137 numbers out of 1500 with overlapping re-attaches, T18). Below the
 * cursor only the muted scan may fold.
 *
 * And the one rewind we ask for on purpose: the reattach's second attach (and
 * its replay of a turn that completed while we were away) starts at the open
 * turn, below a cursor the scan has carried to the end. It used to be let
 * through by its `replaySilent` flag, and so was every frame of the scan's
 * still-live attach that landed while it was on its way: folded live, then
 * again by the replay (43 numbers out of 600, T19). Now it is named by its
 * offset: until a frame starts exactly there, every frame is one the replay
 * will repeat, and is dropped; from there on the replay is contiguous.
 *
 * A FOLDED FRAME SPENDS THE MARK A SCAN CUT SHORT LEFT. `reattachLive` says the
 * cursor stopped inside history that a re-attach must not replay. After the
 * failure the frames that reach us are live ones, and the first one folded puts
 * the cursor at the store's end: nothing behind it is left to skip. Left on, the
 * mark outlived those frames, and the first resync of a later turn jumped to the
 * store's end past that turn's own tail, `result` included (verification of T19,
 * 08/10: "a1,a2," instead of "a1,a2,a3,", the row hung until the watchdog).
 * Spending it when the next turn starts was refuted too: the refused turn goes
 * on as a woken turn, which is no send of ours, and the round trip that spent it
 * widened the window in which a wake folds into the new turn's row.
 *
 * A REWIND GIVEN UP OWES WHAT IT DROPPED. While it waits, the live frames are
 * dropped because its replay will repeat them. If its attach fails (the 90 s ack
 * cap keeps the socket up), the next live frame used to be folded past the
 * cursor, and the replay that came late fell below it: the frames in between were
 * lost (37 numbers out of 380, verification of T19). Now a frame past the cursor
 * waits for one that starts at or below it: the late replay, a resync of the lag
 * probe, or the tail fetched at the exit.
 */
export function admitFrame(c: BrokerCursor, chunk: Buffer, offset: number): { chunk: Buffer; offset: number } | null {
  if (c.rewindFrom !== undefined) {
    if (offset !== c.rewindFrom) return null;
    c.rewindFrom = undefined;
    return folded(c, chunk, offset);
  }
  if (c.rewindLost && offset > c.consumedOffset) return null;
  if (offset < c.consumedOffset && !c.replayMute) {
    const seen = c.consumedOffset - offset;
    if (seen >= chunk.byteLength) return null;
    return folded(c, chunk.subarray(seen), c.consumedOffset);
  }
  return folded(c, chunk, offset);
}

function folded(c: BrokerCursor, chunk: Buffer, offset: number): { chunk: Buffer; offset: number } {
  c.reattachLive = false;
  c.rewindLost = false;
  return { chunk, offset };
}

/**
 * Asks for the rewind from `from` and names it until its replay is folded, so
 * an exit that lands meanwhile closes the turn after it (`closeAfterTail`).
 */
export function rewind<T>(c: BrokerCursor, from: number, attach: (from: number) => Promise<T>): Promise<T> {
  c.rewindFrom = from;
  const p = attach(from);
  const settled = p.then(() => {}, () => {});
  c.rewinding = settled;
  void settled.then(() => { if (c.rewinding === settled) c.rewinding = undefined; });
  return p;
}

/** The rewind will not land (its attach failed, or the re-adoption did): what it dropped is owed (`admitFrame`). */
export function abandonRewind(c: BrokerCursor): void {
  if (c.rewindFrom === undefined) return;
  c.rewindFrom = undefined;
  c.rewindLost = true;
}

/**
 * The child exited: close its turn, after folding what it wrote past our
 * cursor if we were detached (T19).
 *
 * The daemon's `exit` carries its `endOffset`. Attached, every `data` frame
 * precedes the exit on the socket and the gap is zero: nothing changes for a
 * healthy turn. Detached (an attach lost, a socket that dropped), the final text
 * and the `result` sit in the store only, and the turn used to close without
 * them, leaving the row short even after a reload. The daemon keeps the store
 * of a child that exited by itself for a late attach, so one attach from the
 * cursor folds them before the close.
 *
 * Closed as before, saying why the tail was not there: a daemon older than the
 * field (no `endOffset`, no gap to see), a killed child (its store is unlinked
 * with the exit: the attach answers `missing`), a turn stopped by the person
 * (its tail is dropped anyway), a cursor that is not ours to fetch from.
 *
 * `alive` drops before the fetch: a send queued behind this turn starts the
 * moment its `result` folds, and must spawn a fresh child, not write to this
 * dead one. It waits for `exitTail` first (`processForTurn`): frames name only
 * the session, so a tail still on its way when the next child is spawned would
 * be folded by that child's handlers. Set only while a tail is on its way: a
 * send that awaited it on every turn gave a Stop one tick less to find it
 * waiting. One attempt, like the lag probe: a retry recycles the socket every
 * session shares.
 */
export function closeAfterTail(
  c: BrokerCursor,
  endOffset: number | undefined,
  fetch: (from: number) => Promise<{ missing?: boolean }>,
  close: (wasAlive: boolean) => void,
): void {
  // A rewind in flight drops every frame below its start (`admitFrame`), the
  // tail's included, and its replay may still be arriving: closing when the
  // tail's ack came cut the row in the middle of the rewind (4497 numbers out
  // of 10600, CI 09/12, when the exit beat the scan's late ack). The rewind
  // folds first, then the gap is measured from where it left the cursor; one
  // that starts while the tail is on its way is waited for below.
  if (c.rewinding) {
    c.exitTail = c.rewinding.then(() => { c.exitTail = undefined; closeAfterTail(c, endOffset, fetch, close); });
    return;
  }
  const gap = typeof endOffset === "number" ? endOffset - c.consumedOffset : 0;
  if (gap <= 0) { close(c.alive); return; }
  const skip = !c.alive ? "its process was already given up"
    : c.aborting || c.stoppedExit ? "the turn was stopped, and a stopped child's tail is dropped"
    : c.attachPending ? "its first attach had not landed, so there is no cursor of ours to fetch from"
    : c.reattachLive ? "its cursor was left inside the history by a scan cut short, and what follows it there is no new turn"
    : null;
  if (skip) {
    console.warn(`[claude-code] ${c.sessionKey} exited ${gap} byte(s) past what we folded, not fetched: ${skip}`);
    close(c.alive);
    return;
  }
  const wasAlive = c.alive;
  c.alive = false;
  console.warn(`[claude-code] ${c.sessionKey} exited while detached: ${gap} byte(s) past offset ${c.consumedOffset} never reached us, fetching them before closing`);
  c.exitTail = fetch(c.consumedOffset)
    .then(
      (res) => { if (res.missing) console.warn(`[claude-code] ${c.sessionKey}: its tail is lost, the daemon dropped its store (the child was killed)`); },
      (err) => console.warn(`[claude-code] ${c.sessionKey}: could not fetch its tail (${err instanceof Error ? err.message : String(err)}), closing without it`),
    )
    // A rewind sent while the tail was on its way dropped the tail's frames and folds them itself:
    // the close waits for it too, or it lands in the middle of its replay (`exit-first` in CI).
    // A re-adoption asks for it a few microtasks after its scan's ack, and that ack can sit right
    // before the tail's in one chunk: looked for on the next macrotask, or the row closed with the
    // rewind not yet sent, and its replay reached no handler (50 numbers out of 400).
    .then(() => new Promise<void>((r) => setImmediate(r)))
    .then(() => c.rewinding)
    .then(() => { c.exitTail = undefined; close(wasAlive); })
    .catch((err) => console.error(`[claude-code] closing ${c.sessionKey} after its tail threw:`, err));
}
