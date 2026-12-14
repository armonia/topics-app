/**
 * Proof that a delivery is already on main (ancestor of main, or a merged pull
 * request): the card closes without measuring the bar again (1178675b, 9bffca9a).
 */
import type { TasksCore, TasksLate } from "./tasks-scope";
import type { TaskService } from "../services/tasks";
import type { TasksRouterOpts } from "./tasks-opts";
import type { TaskAutoMerge } from "../services/task-automerge";
import type { StopCause } from "../lib/abort-cause";
import { requestCardProcessStop } from "./tasks-shared";

export interface AlreadyLandedDeps {
  svc: TaskService;
  opts: TasksRouterOpts | undefined;
  autoMerge: TaskAutoMerge;
  broadcastToAll: TasksCore["broadcastToAll"];
  dispatcher: TasksCore["dispatcher"];
  cutLiveTurn: (
    t: { id: string; assignedTopicId: string | null; dispatchState: string | null },
    reason: string,
    cause: StopCause,
  ) => boolean;
  reapAfterLand: TasksLate["reapAfterLand"];
}

/** Null when nothing proves the commit landed: the caller goes on with the normal land. */
export async function settleIfAlreadyLanded(
  deps: AlreadyLandedDeps, projectId: string, taskId: string, toMerge: string,
): Promise<{ outcome: "landed"; reason: string } | null> {
  const { svc, opts, autoMerge, broadcastToAll, dispatcher, cutLiveTurn, reapAfterLand } = deps;
  if (!opts?.alreadyLandedProof && !("landedPullRequestProof" in autoMerge)) return null;
  const repoPath = autoMerge.landRepoPath(taskId);
  const onMain = repoPath && opts?.alreadyLandedProof ? await opts.alreadyLandedProof(repoPath, taskId, toMerge).catch(() => null) : null;
  const viaPr = onMain || !("landedPullRequestProof" in autoMerge) ? null
    : await autoMerge.landedPullRequestProof(taskId, toMerge).catch(() => null);
  const proof = onMain ?? (viaPr ? toMerge : null);
  if (proof) {
    try { await opts?.stampLanding?.(taskId, "landed"); } catch { /* the landing badge is best-effort */ }
    svc.addComment({
      taskId, author: "system", kind: "service",
      content: `Già su main: \`${proof.slice(0, 8)}\` lo prova. Chiusa senza rimisurare la barra.`,
    });
    const closed = svc.settleLanded({ taskId, by: "system", reason: `landed: already on main (${proof})` });
    const fresh = svc.get(taskId, { projectId })?.task;
    if (fresh) broadcastToAll({ type: "task:updated", projectId, task: fresh });
    if (closed && closed.status !== "done") {
      const openChildren = (svc.get(taskId, { projectId })?.children ?? [])
        .filter((c) => c.status !== "done")
        .map((c) => `«${c.text}»`);
      if (openChildren.length) {
        svc.addComment({
          taskId, author: "system",
          content:
            `Il lavoro è su main, ma la card NON si chiude: restano ${openChildren.length} sottotask aperti (${openChildren.join(", ")}). ` +
            "Chiudili o archiviali, poi approva questa card.",
        });
      }
    }
    if (closed && closed.status === "done") {
      requestCardProcessStop(opts, taskId);
      dispatcher?.onBlockerDone(taskId);
      if (cutLiveTurn(closed, "il lavoro di questa card è atterrato su main: il turno non serve più", "superseded")) {
        svc.addComment({
          taskId, author: "system",
          content: "Fermato l'agente che stava ancora lavorando su questa card: il suo lavoro è appena atterrato su main.",
        });
      }
    }
    await reapAfterLand(taskId, "landed");
    return { outcome: "landed", reason: `already on main: ${proof}` };
  }
  return null;
}
