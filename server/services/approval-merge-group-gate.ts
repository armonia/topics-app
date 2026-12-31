/**
 * THE APPROVAL ASKS THE MERGE QUEUE FIRST (`approval-merge-group.ts` reads it).
 *
 * A branch the queue already saw fail, unchanged since, is refused with the specs and the run. `force`
 * overrides that refusal ONLY: the approval goes on to the land, and is marked so a pull request the
 * queue threw out goes back in (`mergeQueueHold`). Skipped e2e on a `client/src` change
 * never blocks: it is written on the card and returned with the answer.
 */
import type { Database } from "bun:sqlite";
import { landedOnMain } from "../routes/tasks-ci-phase";
import { recordPathEvent } from "./landing-path";
import { spawnCapped, githubPort } from "./ci-evidence";
import { readApprovalCi, type ApprovalCiPorts, type MergeGroupRed } from "../../scripts/lib/ci/approval-merge-group";
import type { TaskService } from "./tasks";
import type { AppContext } from "../types";

export const MERGE_GROUP_RED_CODE = "merge_group_red";

export interface ApprovalCiVerdict { response: Response | null; warning: string | null; queueRedForced: boolean }
export type ApprovalCiGate = (projectId: string, taskId: string, force: unknown) => Promise<ApprovalCiVerdict>;

export function mergeGroupRefusal(red: MergeGroupRed): string {
  const what = red.tests.length
    ? red.tests.map((t) => (t.title ? `${t.file} › ${t.title}` : t.file)).join("\n")
    : `job ${red.job}, step "${red.step}"`;
  return `La PR #${red.pr} è già caduta nella merge queue su questo stesso ramo (job ${red.job}):\n${what}\nrun: ${red.url}\n` // allow-italian: shown to the person approving
    + "Serve un commit che lo corregga; per approvare comunque e rimettere la PR in coda, ripeti con force."; // allow-italian: shown to the person approving
}

export const skippedE2eWarning = (pr: number): string =>
  `La PR #${pr} tocca client/src e la sua CI ha saltato gli e2e: «controlli verdi» non li comprende, girano per la prima volta nella merge queue.`; // allow-italian: line shown on the board

export function createApprovalCiGate(deps: {
  db: Database;
  svc: TaskService;
  repoPathOf: (projectId: string) => string | null | undefined;
  json: AppContext["json"];
  broadcastToAll: AppContext["broadcastToAll"];
  ports?: ApprovalCiPorts;
}): ApprovalCiGate {
  const ports = deps.ports ?? { run: spawnCapped, repo: (cwd: string) => githubPort().repo(cwd) };
  return async (projectId, taskId, force) => {
    const clear: ApprovalCiVerdict = { response: null, warning: null, queueRedForced: false };
    const card = deps.svc.get(taskId, { projectId })?.task;
    // Whatever the column: the land quick replies are drawn outside review too.
    if (!card || !card.deliveryBranch || landedOnMain(deps.db, card)) return clear;
    const cwd = deps.repoPathOf(projectId);
    if (!cwd) return clear;
    const facts = await readApprovalCi(ports, { cwd, branch: card.deliveryBranch, commit: card.deliveryCommit?.trim() || null });
    if (facts.red && force !== true) {
      const { pr, url, job, tests } = facts.red;
      return { response: deps.json({ error: mergeGroupRefusal(facts.red), code: MERGE_GROUP_RED_CODE, pr, run: url, job, tests }, 409), warning: null, queueRedForced: false };
    }
    const queueRedForced = facts.red !== null;
    if (queueRedForced) recordPathEvent(deps.db, taskId, "approved_over_red");
    if (facts.e2eSkippedPr === null) return { ...clear, queueRedForced };
    const warning = skippedE2eWarning(facts.e2eSkippedPr);
    try {
      deps.svc.addComment({ taskId, author: "system", kind: "service", projectId, content: warning });
      const task = deps.svc.get(taskId, { projectId })?.task;
      if (task) deps.broadcastToAll({ type: "task:updated", projectId, task });
    } catch (e) { console.warn("[review] skipped-e2e line not written on", taskId, e); }
    return { response: null, warning, queueRedForced };
  };
}
