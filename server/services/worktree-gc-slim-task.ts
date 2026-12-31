/**
 * The slim of ONE card's folder, as it reaches review. Moved out of
 * `worktree-gc-runner.ts`, which was at its size ceiling.
 */
import { existsSync } from "node:fs";
import { formatMb, slimWorktree, type parseSlimSkip } from "../../scripts/lib/git/worktree-slim";
import type { WorktreeGcDeps } from "./worktree-gc-runner";

/**
 * Drops the regenerable artifacts from a task's worktree, keeping the folder.
 *
 * Four conditions before touching anything, all of them «is somebody still in
 * there?»: the folder exists, no turn is running on the task, no live preview
 * is serving a `bun run dev` from it, and no process Topics started (a
 * script, a `run_command`) runs inside it. The safety of WHAT is deleted
 * lives entirely in `worktree-slim` (a closed list of names plus a double
 * gate read from git), not here.
 *
 * A live preview or process is a postponement, not a no: the GC pass comes
 * back every 30 minutes and finds it gone once it has ended.
 */
export function createTaskSlim(
  deps: Pick<WorktreeGcDeps, "worktreeOfTask" | "isInFlight" | "previewList">,
  processRunsIn: (absPath: string) => boolean,
  skip: ReturnType<typeof parseSlimSkip>,
) {
  return async function slimWorktreeOfTask(taskId: string): Promise<void> {
    try {
      const wt = deps.worktreeOfTask(taskId);
      if (!wt || !existsSync(wt.absPath)) return;
      if (deps.isInFlight(taskId)) return;
      if (deps.previewList().some((p) => p.taskId === taskId)) return;
      if (processRunsIn(wt.absPath)) return;
      const res = await slimWorktree(wt.absPath, skip);
      if (res.removed.length > 0) {
        console.log(
          `[worktree-slim] ${wt.name}: ${formatMb(res.bytes)} liberati — ` +
          res.removed.map((r) => `${r.relPath} (${formatMb(r.bytes)})`).join(", "),
        );
      }
      for (const e of res.errors) console.warn(`[worktree-slim] ${wt.name}: ${e.relPath} non rimosso — ${e.message}`);
    } catch (err) {
      console.warn("[worktree-slim] fallito", err);
    }
  };
}
