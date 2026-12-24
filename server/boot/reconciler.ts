/**
 * The card reconciler next to today's code (KANBAN-RECON-01). No `effects` port
 * is handed in: here it can only read and record, whatever a board's mode says.
 */
import type { Database } from "bun:sqlite";
import { bootTimerDelay } from "../lib/boot-timer-delay";
import { isThisServerPrimary } from "../lib/primary-role";
import { providerHold } from "../lib/provider-hold";
import { quietSkip } from "../lib/quiet-mode";
import { commitIsAncestor, publishedMainRef } from "../services/branch-status";
import { readWorkflowRules } from "../services/board-workflow";
import { spawnCapped } from "../services/ci-evidence";
import { resolveDeliveryBranch, type DeliveryBranchDeps } from "../services/delivery-branch-ref";
import { createLedger } from "../services/reconciler/ledger";
import { createReconcilerPass } from "../services/reconciler/pass";
import { createTopicsFacts } from "../services/reconciler-topics-facts";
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
}

export function startReconciler(deps: ReconcilerBootDeps): void {
  const facts = createTopicsFacts({
    svc: deps.svc,
    reviewRequired: (projectId) => readWorkflowRules(deps.db, projectId).scheduledReviewMinutes > 0,
    turnAlive: (taskId) => deps.isInFlight(taskId) || !!late.checksGateIsRunning?.(taskId),
    machineBlock: () => late.resourceBlock?.(),
    quotaSpentUntil: () => providerHold()?.untilMs ?? null,
    landPending: (taskId) => ["queued", "running"].includes(deps.landPhase(taskId) ?? ""),
    repoOf: async (task) => {
      const branches = deps.deliveryBranchDeps();
      return (await resolveDeliveryBranch(branches, task.id))?.repoPath ?? branches.boardRepoPath(task.projectId);
    },
    branchExists: async (repo, branch) => {
      for (const ref of [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]) {
        // `spawnCapped`, not `runGit`: a git that never started must not read as "no such branch".
        const r = await spawnCapped(["git", "rev-parse", "--verify", "--quiet", ref], repo);
        if (r.code === 0) return true;
        if (r.code !== 1) return null;
      }
      return false;
    },
    onMain: async (repo, commit) => commitIsAncestor(repo, commit, await publishedMainRef(repo)),
    run: (argv, cwd) => spawnCapped(argv, cwd),
  });
  const pass = createReconcilerPass({
    ledger: createLedger(deps.db),
    facts,
    isActive: isThisServerPrimary,
    log: (line) => console.warn(line),
  });
  const run = () => { void pass().catch((err) => console.warn("[reconciler] pass failed", err)); };
  // It asks `gh` about pull requests: quiet mode arms no timer.
  if (quietSkip("card reconciler")) return;
  setTimeout(run, bootTimerDelay(2 * 60_000)).unref?.();
  setInterval(run, EVERY_MS).unref?.();
}
