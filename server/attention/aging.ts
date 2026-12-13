/**
 * A FINISHED SUBJECT THAT NOBODY OPENS GROWS OLD. With `finishedSeenAfterHours`
 * above zero, a finished subject older than that, with no question, becomes
 * seen. A subject that waits for the person (`needs-you`) never expires: a real
 * question is not a notification.
 */
import type { AttentionSnapshot } from "../../shared/attention";

export function agedFinished(rows: readonly AttentionSnapshot[], now: number, afterHours: number): AttentionSnapshot[] {
  if (!(afterHours > 0)) return [];
  const limit = afterHours * 3_600_000;
  return rows.filter((r) => {
    if (r.state !== "finished" || !r.lit) return false;
    const since = Date.parse(r.since);
    return Number.isFinite(since) && now - since >= limit;
  });
}
