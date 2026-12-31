/**
 * The card reconciler next to today's code (KANBAN-RECON-01). Off on every board
 * until a person switches it: `shadow` reads and records, `on` also acts.
 */
import { outsideOrUndone } from "../services/work-on-main";
import type { Database } from "bun:sqlite";
import { bootTimerDelay } from "../lib/boot-timer-delay";
import { isThisServerPrimary } from "../../scripts/lib/db/primary-role";
import { providerHold } from "../lib/provider-hold";
import { quietSkip } from "../../scripts/lib/db/quiet-mode";
import { commitIsAncestor, publishedMainRef } from "../../scripts/lib/git/branch-status";
import { commitOutsideMain } from "../services/branch-outside-main";
import { carriedByMain } from "../services/reconciler-topics-carried";
import { readWorkflowRules } from "../services/board-workflow";
import { spawnCapped } from "../services/ci-evidence";
import { resolveDeliveryBranch, type DeliveryBranchDeps } from "../services/delivery-branch-ref";
import { createLedger } from "../services/reconciler/ledger";
import { createReconcilerPass } from "../services/reconciler/pass";
import { createTopicsEffects } from "../services/reconciler-topics-effects";
import { createTopicsFacts } from "../services/reconciler-topics-facts";
import { readMachineRed, rerunMachineRed } from "../services/reconciler-topics-ci";
import { readNoCode } from "../services/reconciler-topics-nocode";
import { createTopicsReview, rejectionMessage } from "../services/reconciler-topics-review";
import { ciRedMessage } from "../services/review-ci-gate";
import { isReconcilerOn } from "../services/bounce-rounds";
import type { TaskService } from "../services/tasks";
import { late } from "./late";

/** The pace of today's own review sweep: each pass may ask GitHub once per card in review. */
const EVERY_MS = 10 * 60_000;

export interface ReconcilerBootDeps {
  db: Database;
  svc: TaskService;
  deliveryBranchDeps(): DeliveryBranchDeps;
  isInFlight(taskId: string): boolean;
  landPhase(taskId: string): string | null;
  landFailure(taskId: string): string | null;
  recover(): Promise<void>;
  changed(taskId: string): void;
}

export function startReconciler(deps: ReconcilerBootDeps): void {
  const repoOf = async (task: { id: string; projectId: string }) => {
    const branches = deps.deliveryBranchDeps();
    return (await resolveDeliveryBranch(branches, task.id))?.repoPath ?? branches.boardRepoPath(task.projectId);
  };
  const onMain = async (repo: string, commit: string) => commitIsAncestor(repo, commit, await publishedMainRef(repo));
  const carried = async (repo: string, commit: string, branch: string) =>
    carriedByMain(spawnCapped, repo, commit, branch, await publishedMainRef(repo));
  const outsideMain = async (repo: string, branch: string, commit: string | null) =>
    commitOutsideMain(spawnCapped, repo, branch, commit, await publishedMainRef(repo), (sha) => carried(repo, sha, branch));
  const reviews = createTopicsReview({
    db: deps.db,
    svc: deps.svc,
    repoOf,
    run: (argv, cwd) => spawnCapped(argv, cwd),
    isActive: isThisServerPrimary,
    machineBlock: () => late.resourceBlock?.(),
    bounce: (projectId, taskId, why) => late.reviewBounce?.(projectId, taskId, why) ?? false,
    tryLand: async (projectId, taskId) => late.tryAutoLand?.(projectId, taskId),
    changed: deps.changed,
    alreadyInMain: async (taskId) => {
      const task = deps.svc.get(taskId)?.task;
      if (!task?.deliveryBranch || !task.deliveryCommit) return false;
      const repo = await repoOf(task);
      return !!repo && carried(repo, task.deliveryCommit, task.deliveryBranch);
    },
  });
  const facts = createTopicsFacts({
    svc: deps.svc,
    reviews,
    // "On" reviews every delivery (KANBAN-RECON-05); otherwise the board's own pace says.
    reviewRequired: (projectId) => isReconcilerOn(deps.db, projectId) || readWorkflowRules(deps.db, projectId).scheduledReviewMinutes > 0,
    turnAlive: (taskId) => deps.isInFlight(taskId) || !!late.checksGateIsRunning?.(taskId),
    machineBlock: () => late.resourceBlock?.(),
    quotaSpentUntil: () => providerHold()?.untilMs ?? null,
    // An automatic land that waits for open turns is in progress too: asking again would count as a retry.
    landPending: (taskId) => ["queued", "running"].includes(deps.landPhase(taskId) ?? "") || !!late.autoLandIsWaiting?.(taskId),
    repoOf,
    outsideMain,
    machineRed: readMachineRed,
    boardRepo: (projectId) => deps.deliveryBranchDeps().boardRepoPath(projectId),
    landFailure: deps.landFailure,
    branchExists: async (repo, branch) => {
      for (const ref of [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]) {
        // `spawnCapped`, not `runGit`: a git that never started must not read as "no such branch".
        const r = await spawnCapped(["git", "rev-parse", "--verify", "--quiet", ref], repo);
        if (r.code === 0) return true;
        if (r.code !== 1) return null;
      }
      return false;
    },
    onMain,
    carried,
    run: (argv, cwd) => spawnCapped(argv, cwd),
  });
  const effects = createTopicsEffects({
    svc: deps.svc,
    recover: deps.recover,
    relaunchLand: async (projectId, taskId) => {
      if (!late.relaunchLand) throw new Error("the land queue is not ready");
      await late.relaunchLand(projectId, taskId);
    },
    outsideMain: async (taskId) => {
      const task = deps.svc.get(taskId)?.task;
      if (!task?.deliveryBranch || !task.deliveryCommit) return undefined;
      const repo = await repoOf(task);
      return repo ? outsideOrUndone(await outsideMain(repo, task.deliveryBranch, task.deliveryCommit), repo, task.deliveryCommit) : undefined;
    },
    returnConflict: async (projectId, taskId) => {
      if (!late.returnConflict) throw new Error("the conflict step is not ready");
      return late.returnConflict(projectId, taskId);
    },
    noCode: (taskId) => readNoCode(taskId, { svc: deps.svc, repoOf, onMain, outsideMain }),
    rerunCi: async (taskId, head) => {
      const task = deps.svc.get(taskId)?.task;
      const repo = task ? await repoOf(task) : null;
      if (!repo) throw new Error("the card's repository was not found");
      return rerunMachineRed(repo, head, (argv, cwd) => spawnCapped(argv, cwd));
    },
    requestReview: (taskId, commit) => reviews.request(taskId, commit),
    bounceRejected: (taskId, commit) => {
      const task = deps.svc.get(taskId)?.task;
      if (task) late.reviewBounce?.(task.projectId, taskId, rejectionMessage(commit, reviews.row(taskId, commit)?.reason ?? "see the thread"));
    },
    bounceCiRed: (taskId, commit, check) => {
      const task = deps.svc.get(taskId)?.task;
      return !!task && (late.reviewBounce?.(task.projectId, taskId, ciRedMessage(commit, check)) ?? false);
    },
    changed: deps.changed,
  });
  const pass = createReconcilerPass({
    ledger: createLedger(deps.db),
    facts,
    effects,
    isActive: isThisServerPrimary,
    log: (line) => console.warn(line),
  });
  // The pump also takes up the reviews a restart cut.
  const run = () => { reviews.pump(); void pass().catch((err) => console.warn("[reconciler] pass failed", err)); };
  // It asks `gh` about pull requests: quiet mode arms no timer.
  if (quietSkip("card reconciler")) return;
  setTimeout(run, bootTimerDelay(2 * 60_000)).unref?.();
  setInterval(run, EVERY_MS).unref?.();
}
