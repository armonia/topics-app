/**
 * WHICH ROWS PLAY THE ENTRANCE: the ones that ARRIVED while the list was on
 * screen, and nothing else.
 *
 * `message-appear` (a 200 ms slide and fade) is the sign that a message just
 * came in. It used to sit on every row, and a virtual list mounts rows all the
 * time without anything arriving: a chat opened again after a tab switch, the
 * list rebuilt beside a new split, the phone keyboard closing. Measured in the
 * UI audit of 2026-09-29 (panes:F3): 13 history bubbles replayed the entrance
 * on a phone chat switch, 9 on the return to a chat already loaded, 10 when a
 * browser pane opened beside a chat, 3 when the keyboard closed. It looked like
 * the conversation blinking in again, on the most repeated gesture of the app.
 *
 * The rule: every id the list holds before it has settled (the history, the
 * local copy, whatever the opening brought) is KNOWN and never animates. An id
 * seen for the first time after the list settled is an arrival, and its row
 * animates if it mounts within `ENTRANCE_WINDOW_MS` of that moment. A row
 * Virtuoso mounts again later, scrolling back to it, is history by then.
 *
 * One tracker per mounted list; a change of topic starts it over, as a fresh
 * opening.
 */
export const ENTRANCE_WINDOW_MS = 1000;

export class MessageEntrance {
  private topicId: string | null = null;
  private readonly known = new Set<string>();
  private readonly arrivedAt = new Map<string, number>();
  /** The ids of the last `note`, in order: where a renamed row was. */
  private lastIds: string[] = [];

  /**
   * Record the ids the list holds now. Idempotent, so it can run during render
   * (StrictMode renders twice). `settled` is whether the list had settled on
   * screen BEFORE this render: a row that is already in the first settled
   * frame is history, not an arrival.
   */
  note(topicId: string, ids: Iterable<string>, settled: boolean, now: number): void {
    if (topicId !== this.topicId) {
      this.topicId = topicId;
      this.known.clear();
      this.arrivedAt.clear();
      this.lastIds = [];
      // The first render of a new topic can still carry the old `settled`.
      settled = false;
    }
    const list = [...ids];
    const present = new Set(list);
    // Nothing arrives ABOVE a row already here: that is the rest of the history,
    // merged. Taken for arrivals, a jump into it drew the whole page from
    // opacity 0, an empty chat for a frame.
    const firstKnown = list.findIndex((id) => this.known.has(id));
    list.forEach((id, i) => {
      if (this.known.has(id)) return;
      this.known.add(id);
      // A RENAME IS NOT AN ARRIVAL. The reply drawn under a local id
      // (`msg_…`) takes the server's id when the history is read again at the
      // end of the turn: same row, same place, new name. Taken for an arrival,
      // it replayed the 6px slide on a bubble already on screen, and the
      // reasoning row, the text and the meta row all went down 6px right after
      // the loader went (card 40ea050c). The new name inherits the old one's
      // state, so an entrance still playing goes on playing.
      const before = this.lastIds[i];
      if (before !== undefined && before !== id && !present.has(before) && this.known.has(before)) {
        const at = this.arrivedAt.get(before);
        if (at !== undefined) this.arrivedAt.set(id, at);
        return;
      }
      if (settled && i >= firstKnown) this.arrivedAt.set(id, now);
    });
    this.lastIds = list;
  }

  /** Whether the row of `id`, mounting at `now`, is a message that just came in. */
  isEntering(id: string, now: number): boolean {
    const at = this.arrivedAt.get(id);
    return at !== undefined && now - at < ENTRANCE_WINDOW_MS;
  }
}
