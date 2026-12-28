/**
 * The close markers of `pane-store-v2`, as the SERVER writes them.
 *
 * A marker is spread over three parallel maps: `tombstones` (when, by the
 * clock), `tombstoneSeqs` (where in the shared history) and
 * `tombstoneArchived`. The client compares the seq with the pane's `openedSeq`
 * to tell a close from a later reopen. Server writers used to touch the first
 * map only, and that broke both ways:
 *  - no seq: the close beat every later reopen. On 28/12, 28 projects of one
 *    install closed themselves again a second and a half after each click;
 *  - the seq of an OLDER close left in place: the new close lost to a pane
 *    opened in between, and the tab that was closed came back.
 *
 * So: `markPaneClosed` drops the old seq, and `datePaneCloses` gives the new
 * one once the row's `server_seq` is known, before the row is stored.
 */

type Marks = Record<string, unknown>;

function mapOf(value: unknown, key: string): Marks | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const marks = (value as Marks)[key];
  return marks && typeof marks === "object" && !Array.isArray(marks) ? (marks as Marks) : null;
}

const isSeq = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;

/** Marks `id` as closed at `at`. In place; the seq comes from `datePaneCloses`. */
export function markPaneClosed(snapshot: Record<string, unknown>, id: string, at: number): void {
  let marks = mapOf(snapshot, "tombstones");
  if (!marks) snapshot.tombstones = marks = {};
  marks[id] = at;
  const seqs = mapOf(snapshot, "tombstoneSeqs");
  if (seqs) delete seqs[id];
}

/** True when `id` is a pane of the snapshot, or a tab one of its groups lists. */
export function isPaneOpen(snapshot: Record<string, unknown>, id: string): boolean {
  if (id in (mapOf(snapshot, "panes") ?? {})) return true;
  const groups = Object.values(mapOf(snapshot, "groups") ?? {}) as ({ paneIds?: unknown } | null)[];
  return groups.some((group) => Array.isArray(group?.paneIds) && group.paneIds.includes(id));
}

/** Removes the marker of `id` from every map. True when one was there. */
export function retractPaneClose(snapshot: Record<string, unknown>, id: string): boolean {
  let removed = false;
  for (const key of ["tombstones", "tombstoneSeqs", "tombstoneArchived"]) {
    const marks = mapOf(snapshot, key);
    if (!marks || !(id in marks)) continue;
    delete marks[id];
    removed = true;
  }
  return removed;
}

/**
 * Gives a seq to every close that has none: the highest the row knows, the same
 * rule the client applies on read (`sanitizeSnapshot.ts`, `dateUndatedCloses`).
 * In place; true when something changed. A value without markers is untouched.
 */
export function datePaneCloses(snapshot: unknown, serverSeq: number): boolean {
  const marks = mapOf(snapshot, "tombstones");
  if (!marks || !isSeq(serverSeq)) return false;
  const root = snapshot as Record<string, unknown>;
  const seq = Math.max(serverSeq, isSeq(root.lastSeq) ? root.lastSeq : 0);
  const known = mapOf(root, "tombstoneSeqs");
  const seqs: Marks = known ?? {};
  let changed = false;
  for (const [id, mark] of Object.entries(marks)) {
    if (isSeq(seqs[id])) continue;
    if (mark && typeof mark === "object" && isSeq((mark as { seq?: unknown }).seq)) continue;
    seqs[id] = seq;
    changed = true;
  }
  if (changed && !known) root.tombstoneSeqs = seqs;
  return changed;
}
