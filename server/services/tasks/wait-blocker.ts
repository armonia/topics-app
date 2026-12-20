import type { Database } from "bun:sqlite";

/**
 * The card a free-text wait names ("aspetta la card 978bcf9b"): a full id or its 8-char prefix, only if it
 * is a live, open card of the same project that is not blocked by the waiter (no two-card loop).
 */
export function namedWaitBlocker(db: Database, text: string, waiterId: string): string | null {
  const waiter = db.prepare("SELECT project_id FROM tasks WHERE id = ?").get(waiterId) as { project_id: string | null } | null;
  if (!waiter) return null;
  for (const m of text.matchAll(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\b/gi)) {
    const ref = m[0].toLowerCase();
    const hit = (ref.length === 8
      ? db.prepare("SELECT * FROM tasks WHERE id LIKE ? || '%' AND id != ? LIMIT 2").all(ref, waiterId)
      : db.prepare("SELECT * FROM tasks WHERE id = ? AND id != ?").all(ref, waiterId)) as Array<Record<string, unknown>>;
    if (hit.length !== 1) continue;
    const b = hit[0];
    if (b.project_id !== waiter.project_id || b.archived === 1 || b.status === "done" || b.blocked_by_task_id === waiterId) continue;
    return b.id as string;
  }
  return null;
}

/**
 * The block closed: a card that waited on it by words is released with it (the block itself clears by
 * `isDispatchBlocked`, the wait would otherwise sit out its window). Mail waits keep their own wake.
 */
export function releaseWaitsOnBlocker(db: Database, blockerId: string, ts: string): void {
  db.prepare(
    `UPDATE tasks SET wait_reason = NULL, wait_since = NULL, wait_streak = 0, dispatch_deferred_until = NULL,
        dispatch_state = 'queued', dispatch_error = NULL, updated_at = ?
      WHERE blocked_by_task_id = ? AND status = 'todo' AND archived = 0
        AND wait_reason IS NOT NULL AND wait_reason NOT LIKE 'mail-wait:%'`,
  ).run(ts, blockerId);
}

/** A wait that names a card IS a block on that card; the text stays as the note. */
export function applyNamedWaitBlocker(db: Database, waiterId: string, text: string): void {
  const row = db.prepare("SELECT blocked_by_task_id FROM tasks WHERE id = ?").get(waiterId) as { blocked_by_task_id: string | null } | null;
  if (!row || row.blocked_by_task_id) return;
  const named = namedWaitBlocker(db, text, waiterId);
  if (named) db.prepare("UPDATE tasks SET blocked_by_task_id = ? WHERE id = ?").run(named, waiterId);
}
