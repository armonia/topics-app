/**
 * THE END OF A CARD'S WAIT FOR A PULL REQUEST, checked at the top of each dispatch pass of its board.
 *
 * Merged: the card goes on in this same pass. Closed because it was collected into another pull request: the
 * wait moves to that one. Closed with nothing to follow, or not found: the wait ends and a queued card asks a
 * person, so no card waits for something that will never happen. A read that fails changes nothing.
 */
import type { PrReader } from "../pr-waits/service";
import type { DispatcherCtx } from "./task-dispatcher-context";
import type { PrSnapshot } from "../pr-waits/service";

/** What the dispatcher needs to read a card's pull request. */
export interface PrGateDeps {
  /** One look at a pull request. Absent ⇒ the wait is never checked. */
  readPr?: PrReader;
  /** `owner/name` on GitHub of a project checkout, or null when it has none. */
  prRepo?: (projectPath: string) => Promise<string | null>;
}

export function createPrGate(ctx: DispatcherCtx) {
  async function check(projectId: string): Promise<void> {
    const { deps, log } = ctx.core;
    if (!deps.readPr || !deps.prRepo) return;
    const waiting = deps.svc.prWaiters(projectId);
    if (!waiting.length) return;
    const path = deps.resolveProject(projectId)?.path;
    // No checkout or no GitHub origin: nothing can be learned this time, and the card keeps its wait.
    const repo = path ? await deps.prRepo(path) : null;
    if (!repo) return;
    const seen = new Map<number, PrSnapshot | null | undefined>();
    for (const { taskId, pr } of waiting) {
      if (!seen.has(pr)) {
        const got = await deps.readPr(repo, pr).catch((err) => ({ ok: false as const, error: String(err) }));
        if (!got.ok) log(`pull request ${repo}#${pr} unreadable: ${got.error}`);
        seen.set(pr, got.ok ? got.value : undefined);
      }
      const snapshot = seen.get(pr);
      // The read awaited: a person may have changed or removed the wait meanwhile.
      if (snapshot === undefined || deps.svc.get(taskId)?.task.blockedByPr !== pr) continue;
      const task = snapshot?.state === "OPEN" ? deps.svc.showPrWait(taskId) : deps.svc.endPrWait({
        taskId,
        outcome: !snapshot ? "missing" : snapshot.state === "MERGED" ? "merged" : "closed",
        successor: snapshot?.successor ?? null,
      });
      if (task) ctx.queue.emit(task);
    }
  }
  return { check };
}
