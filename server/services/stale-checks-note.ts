import { staleChecksNote } from "../../shared/person-copy";
interface StaleChecksDeps {
  addComment(args: { taskId: string; author: string; content: string; kind: "service" }): unknown;
}

/**
 * One service comment per pair of shas: a card held by `landIntent` whose
 * bar never measured the commit it actually delivers is not left mute
 * (card a9093b8e, 28/11: `a467677d` sat 47 minutes, `968b6717` 33, neither
 * one saying why). Called again on the SAME pair does nothing. The sweep
 * that calls this runs every few seconds while the card is pending.
 */
export function createStaleChecksNoter(deps: StaleChecksDeps) {
  const staleChecksNoted = new Map<string, string>();
  return function noteStaleChecks(taskId: string, checksCommit: string | null, deliveryCommit: string): void {
    const pair = `${checksCommit ?? "null"}->${deliveryCommit}`;
    if (staleChecksNoted.get(taskId) === pair) return;
    staleChecksNoted.set(taskId, pair);
    try {
      deps.addComment({
        taskId, author: "system", kind: "service",
        content: staleChecksNote(Boolean(checksCommit)),
      });
    } catch { /* a trace, not a gate */ }
  };
}
