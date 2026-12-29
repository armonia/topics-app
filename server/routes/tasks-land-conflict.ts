/**
 * The router's side of the conflict step (KANBAN-RECON-07): its wiring, the door
 * the review sweep and the reconciler knock on, and what a land that hit a
 * conflict does with the card.
 */
import type { Database } from "bun:sqlite";
import { runRepoScript, type AutoMergeResult } from "../services/task-automerge";
import { conflictInstructions, createConflictStep, type ConflictPlan } from "../services/conflict-step";
import { cardOwners, markConflictForPerson, markConflictResolvedByAi } from "../services/step-owners";
import { bouncesSinceHuman, MAX_AUTO_BOUNCES } from "../services/red-bounce";
import { isReconcilerOn } from "../services/bounce-rounds";
import { isHeldByBounceCap } from "../services/tasks/review-bounce";
import type { Task, TaskService } from "../services/tasks";
import type { TasksCore } from "./tasks-scope";
import type { TasksRouterOpts } from "./tasks-opts";

export interface LandConflictDeps {
  db: Database;
  svc: TaskService;
  opts: TasksRouterOpts | undefined;
  capture(taskId: string): Promise<boolean>;
  turnIsLive(task: Task): boolean;
  /** The card's runs happen on another machine. */
  onNode(task: Task): boolean;
  broadcast: TasksCore["broadcastToAll"];
  /** Sends a card in review back to its agent with these words; false = the board kept it. */
  bounce(projectId: string, taskId: string, message: string): boolean;
  /** Hands a card the land pulled back to whoever has to redo the work. */
  sendBack(projectId: string, taskId: string, message: string): void;
}

/**
 * Closed by someone's decision: a person, or the coordinator writing for them (`agent`). A failed
 * land never reopens such a card, it says what stayed on the branch (26/12: 3085177d, 44208ce6).
 * Only the machine's own closes (`system`) and legacy rows are withdrawn.
 */
export function closedOnPurpose(task: Pick<Task, "status" | "doneActor">): boolean {
  return task.status === "done" && (task.doneActor === "human" || task.doneActor === "agent");
}

/** The line a card that stays closed carries after a failed land. */
export function stayedClosedLine(task: Pick<Task, "deliveryBranch" | "deliveryCommit">): string {
  const branch = task.deliveryBranch?.trim();
  const commit = task.deliveryCommit?.trim().slice(0, 9);
  const left = branch
    ? `Sul ramo \`${branch}\` resta fuori da main il lavoro consegnato${commit ? ` (commit \`${commit}\`)` : ""}`
    : commit ? `Il commit consegnato \`${commit}\` resta fuori da main` : "La consegna resta fuori da main";
  return `La card resta chiusa (l'ha chiusa una persona o la regia). ${left}: landa a mano dal branch, o riapri tu stesso la card se va rifatta.`;
}

export function createLandConflicts(deps: LandConflictDeps) {
  const { db, svc, opts } = deps;
  const step = createConflictStep({
    db, svc,
    repoOf: async (taskId) => (await opts?.integrationRepo?.(taskId).catch(() => null)) ?? null,
    capture: deps.capture,
    regenerate: (cwd) => runRepoScript(cwd, ["scripts/gen-migrations-manifest.ts"]),
    switchBranch: opts?.switchTaskBranch,
    onNode: deps.onNode,
    github: opts?.conflictGithub,
    changed: (taskId) => {
      const fresh = svc.get(taskId)?.task;
      if (fresh) deps.broadcast({ type: "task:updated", projectId: fresh.projectId, task: fresh });
    },
  });

  /** The send back just refused met one of the two caps: the red rounds, or the review to work bounces. */
  function cappedOut(taskId: string): boolean {
    const got = svc.get(taskId);
    if (got?.task.status !== "review") return false;
    // With the reconciler "on" the red rounds cap nothing: its single count writes the question the first test reads.
    return isHeldByBounceCap(got.task.description)
      || (!isReconcilerOn(db, got.task.projectId) && bouncesSinceHuman(got.comments) >= MAX_AUTO_BOUNCES);
  }

  async function returnConflict(projectId: string, taskId: string): Promise<boolean> {
    const task = svc.get(taskId, { projectId })?.task;
    if (!task || task.status !== "review" || deps.turnIsLive(task)) return false;
    const owner = cardOwners(db, taskId, svc.getBoardSettings(projectId).dispatchAutoMerge).conflict;
    // `conflict = person`: nothing automatic, the card only says it is theirs.
    if (owner === "person" || svc.agentBarred(taskId)) {
      markConflictForPerson(db, taskId, task.deliveryCommit);
      return false;
    }
    const plan = await step.plan(taskId);
    if (plan.kind === "refreshed") return true;
    if (plan.kind !== "send") return false;
    // A card already asking a person something is refused for that, not for a cap.
    const asking = !!task.humanAsk?.trim();
    if (!deps.bounce(projectId, taskId, plan.message)) {
      if (!asking && cappedOut(taskId)) plan.capped();
      return false;
    }
    await plan.sent();
    if (owner === "ai_ask") markConflictResolvedByAi(db, taskId);
    return true;
  }

  async function landConflict({ projectId, taskId, res, toMerge, closedByHuman }: {
    projectId: string; taskId: string; res: Extract<AutoMergeResult, { status: "conflict" }>;
    toMerge: string | null; closedByHuman: boolean;
  }): Promise<void> {
    // The card LEAVES `done`, and the history line has to say why and be signed by the machine:
    // `by: "system"` for the signature, `statusReason` for the cause, the comment below for the
    // instruction. `actor: "human"` is the axis of permissions (no agent may move a closed card back).
    // Two conflicts: bringing main INTO the old branch (the files are known), or publishing it.
    const rc = res.realignConflict;
    // A pull request GitHub refuses to merge: no realign, but the files are known all the same.
    const prFiles = res.conflictFiles;
    const localFiles = res.mergeConflictFiles;
    const files = rc?.files ?? prFiles ?? localFiles ?? [];
    const prConflictLine = prFiles
      ? `La PR della card è in conflitto con main${prFiles.length > 0 ? ` su ${prFiles.length} file: ${prFiles.slice(0, 20).join(", ")}` : ""}. Non ho landato niente. `
      : `Merge automatico in conflitto con main${localFiles ? ` su ${localFiles.length} file: ${localFiles.slice(0, 20).join(", ")}` : ""}. `;
    const fileNames = files.length > 0 ? files.slice(0, 20).join(", ") : "nessun file elencabile";
    // Re-read AFTER the await: the owner may have closed or reopened the
    // card while the land ran, and the value taken before it is stale.
    const nowClosedByHuman = (() => {
      try {
        const fresh = svc.get(taskId, { projectId })?.task;
        return !!fresh && closedOnPurpose(fresh);
      } catch { return closedByHuman; }
    })();
    const conflictOwner = cardOwners(db, taskId, svc.getBoardSettings(projectId).dispatchAutoMerge).conflict;
    const personsTurn = conflictOwner === "person" || svc.agentBarred(taskId);
    // The conflict step first: it cures a generated list itself, names the cards and counts the rounds.
    // A merge can start from `done` too: a card the machine closed gets the same step.
    const status = svc.get(taskId, { projectId })?.task.status;
    const reachable = status === "review" || status === "done";
    const plan: ConflictPlan | null = !reachable || nowClosedByHuman || personsTurn ? null
      : await step.plan(taskId, { files, force: true }).catch((err: unknown) => ({ kind: "wait" as const, why: String(err) }));
    if (!nowClosedByHuman && personsTurn) {
      markConflictForPerson(db, taskId, toMerge);
      svc.addComment({ taskId, author: "system", content: `${prConflictLine}Non ho portato niente su main: il conflitto tocca a una persona.` });
    } else if (nowClosedByHuman) {
      const kept = stayedClosedLine(svc.get(taskId, { projectId })?.task ?? { deliveryBranch: null, deliveryCommit: toMerge });
      svc.addComment({
        taskId, author: "system",
        content: rc
          ? `Il ramo era indietro di ${rc.behind} commit su main e riportare main dentro il ramo ha fatto conflitto su ${files.length} file: ${fileNames}. Non ho landato niente. ${kept}`
          : `${prConflictLine}${kept}`,
      });
    } else if (plan?.kind === "refreshed" || plan?.kind === "exhausted") {
      // Not merged: the card waits in review, to be landed again or taken by a person.
      if (status === "done") {
        svc.update({ taskId, actor: "human", by: "system", projectId, patch: { status: "review" }, statusReason: "il land ha fatto conflitto con main" });
      }
    } else {
      if (conflictOwner === "ai_ask") markConflictResolvedByAi(db, taskId);
      const sentBack = svc.update({
        taskId, actor: "human", by: "system", projectId,
        patch: { status: "in_progress" },
        statusReason: rc
          ? `riportare main nel ramo (indietro di ${rc.behind}) ha fatto conflitto`
          : "il land ha fatto conflitto con main",
      });
      // The bounce cap can refuse the move: the card stays in review for the owner, and nobody resumes.
      if (sentBack.status === "review" && plan?.kind === "send") plan.capped();
      if (sentBack.status === "in_progress") {
        svc.addComment({
          taskId, author: "system",
          content: rc
            ? `Il ramo era indietro di ${rc.behind} commit su main e riportare main dentro il ramo ha fatto conflitto su ${files.length} file: ${fileNames}. Non ho landato niente. Rimando all'agent per riconciliare.`
            : `${prConflictLine}Rimando all'agent per risolvere.`,
        });
        deps.sendBack(projectId, taskId, plan?.kind === "send" ? plan.message : conflictInstructions({ files, who: [], newBranch: null }));
        if (plan?.kind === "send") await plan.sent();
      }
    }
  }

  return { conflictStep: step, returnConflict, landConflict, cappedOut };
}
