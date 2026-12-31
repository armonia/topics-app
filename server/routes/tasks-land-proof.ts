/**
 * Proof that a delivery is already on main (ancestor of main, or a merged pull
 * request): the card closes without measuring the bar again (1178675b, 9bffca9a).
 */
import { alreadyOnMainNote } from "../../shared/person-copy";
import type { TasksCore, TasksLate } from "./tasks-scope";
import type { TaskService } from "../services/tasks";
import type { TasksRouterOpts } from "./tasks-opts";
import type { TaskAutoMerge } from "../services/task-automerge";
import type { StopCause } from "../lib/abort-cause";
import { isReconcilerOn } from "../services/bounce-rounds";
import type { Database } from "bun:sqlite";
import { requestCardProcessStop } from "./tasks-shared";
import { judgedCommitTag, NOTHING_TO_LAND_HEAD } from "../services/visual-ok-gate";
import { workOnPublishedMain } from "../services/work-on-main";
import { commitIsAncestor, publishedMainRef } from "../../scripts/lib/git/branch-status";
import { landedMergeRange } from "../services/task-diff-range";
import { releaseLandedMain } from "./tasks-land-release";

export interface AlreadyLandedDeps {
  db: Database;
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
  /** Git cannot say whether the work is still there: the decision to land is kept and asked again. */
  waitForGit: (projectId: string, taskId: string) => { outcome: "waiting" | "skipped"; reason: string };
}

export const restReason = (commit: string): string => `sul ramo c'è anche il commit ${commit.slice(0, 10)}, che non è su main`; // allow-italian: note on the card
export const staysOpenNote = (reason: string): string => `La card non si chiude: ${reason}. Consegnala di nuovo, oppure approvala come superata.`; // allow-italian: note on the card

/** Proven on main but not all of the branch: the card stays open and nothing is merged on its own. */
async function holdForRest(deps: AlreadyLandedDeps, projectId: string, taskId: string, toMerge: string, repoPath: string | null) {
  const task = deps.svc.get(taskId, { projectId })?.task;
  if (!repoPath || !task?.deliveryBranch || !deps.opts?.branchOutsideMain) return null;
  const outside = await deps.opts.branchOutsideMain(repoPath, task.deliveryBranch, toMerge).catch(() => undefined);
  if (outside === null) return null;
  // Git or GitHub did not answer: nothing is known about the branch, so the decision to land stays.
  if (outside === undefined) return deps.waitForGit(projectId, taskId);
  const reason = restReason(outside);
  deps.svc.setLandIntent({ taskId, who: null });
  deps.svc.addComment({ taskId, author: "system", once: true, content: staysOpenNote(reason) });
  const fresh = deps.svc.get(taskId, { projectId })?.task;
  if (fresh) deps.broadcastToAll({ type: "task:updated", projectId, task: fresh });
  return { outcome: "skipped" as const, reason };
}

/** The work reached main and is not all there now: the card stays in review, and its commit is not judged again. */
function holdUndone(deps: AlreadyLandedDeps, projectId: string, taskId: string, commit: string) {
  const reason = "il lavoro consegnato è entrato su main e poi è stato annullato o riscritto, in tutto o in parte"; // allow-italian: reason kept on the card
  deps.svc.setLandIntent({ taskId, who: null });
  deps.svc.addComment({
    taskId, author: "system", once: true,
    content: `${NOTHING_TO_LAND_HEAD} ${reason}${judgedCommitTag(commit)}. La card resta in review.`,
  });
  const fresh = deps.svc.get(taskId, { projectId })?.task;
  if (fresh) deps.broadcastToAll({ type: "task:updated", projectId, task: fresh });
  return { outcome: "skipped" as const, reason };
}

/** Is the delivered commit on the published main: by ancestry, or inside the merge this card wrote there. */
export async function alreadyLandedProof(repoPath: string, taskId: string, commit: string): Promise<string | null> {
  const mainRef = await publishedMainRef(repoPath);
  if ((await commitIsAncestor(repoPath, commit, mainRef)) === true) return commit;
  const merge = await landedMergeRange(repoPath, taskId, { mainRef }).catch(() => null);
  if (!merge) return null;
  const sha = merge.range.split("..")[1] ?? "";
  return sha && (await commitIsAncestor(repoPath, commit, sha)) === true ? sha : null;
}

/** Null when nothing proves the commit landed: the caller goes on with the normal land. */
export async function settleIfAlreadyLanded(
  deps: AlreadyLandedDeps, projectId: string, taskId: string, toMerge: string,
): Promise<{ outcome: "landed" | "skipped" | "waiting"; reason: string } | null> {
  const { svc, opts, autoMerge, broadcastToAll, dispatcher, cutLiveTurn, reapAfterLand } = deps;
  if (!opts?.alreadyLandedProof && !opts?.deliveryCarried && !("landedPullRequestProof" in autoMerge)) return null;
  const repoPath = autoMerge.landRepoPath(taskId);
  const onMain = repoPath && opts?.alreadyLandedProof ? await opts.alreadyLandedProof(repoPath, taskId, toMerge).catch(() => null) : null;
  const viaPr = onMain || !("landedPullRequestProof" in autoMerge) ? null
    : await autoMerge.landedPullRequestProof(taskId, toMerge).catch(() => null);
  // Brought to main by another pull request (a group squashed into one commit): merging the old branch again
  // would only conflict. This proof covers the whole branch itself.
  const carried = !onMain && !viaPr && isReconcilerOn(deps.db, projectId)
    && !!(await opts?.deliveryCarried?.(taskId).catch(() => false));
  const proof = onMain ?? (viaPr || carried ? toMerge : null);
  if (proof) {
    // Arriving is not staying: none of the three proofs says the work was not taken back since.
    const work = repoPath ? await (opts?.workOnMain ?? workOnPublishedMain)(repoPath, toMerge) : "there";
    if (work === "gone") return holdUndone(deps, projectId, taskId, toMerge);
    if (work === "unclear") return deps.waitForGit(projectId, taskId);
    const held = carried ? null : await holdForRest(deps, projectId, taskId, toMerge, repoPath);
    if (held) return held;
    try { await opts?.stampLanding?.(taskId, "landed"); } catch { /* the landing badge is best-effort */ }
    svc.addComment({
      taskId, author: "system", kind: "service",
      content: alreadyOnMainNote(),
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
    // The land through GitHub's merge queue ENDS HERE: the queue merged the pull request, and the
    // next land finds it on main. The local merge path asks for the release after its own merge;
    // this one has to ask too, or no queued land ever reaches production (15-17/12, 68 PRs).
    // `null`: the newest main, read from origin, since the local main may not have the merge yet.
    if (repoPath) await releaseLandedMain(svc, opts, taskId, repoPath, null);
    return { outcome: "landed", reason: `already on main: ${proof}` };
  }
  return null;
}
