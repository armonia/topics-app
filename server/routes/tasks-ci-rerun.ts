/**
 * THE CARD THAT WAITS FOR A BROKEN CI UNBLOCKS ITSELF (card ac99c1f4, 29/11/2026).
 *
 * A card held in review because the CI gave no verdict (`unmeasuredStop` in
 * tasks-land.ts) is measured again by the review sweep, and re-reading a run
 * that closed with zero jobs gives the same nothing for ever. So the sweep first
 * asks GitHub to run those runs again, within the ceiling the service keeps on
 * the card (`services/ci-zero-job-rerun.ts`: one every ten minutes, six per
 * commit). Then the bar is measured as usual, and a green verdict lands the card
 * on the decision it kept (`landIntent`).
 *
 * Its own file and not a function inside `tasks-land.ts`: that one is at its size
 * ceiling (`check:bloat`), and this is a step of the sweep, not of the land.
 */
import { githubPort } from "../services/ci-evidence";
import {
  realZeroJobRerunPort, rerunZeroJobRuns, ZERO_JOB_RERUN_MAX,
  type ZeroJobRerunPort, type ZeroJobRerunStore,
} from "../services/ci-zero-job-rerun";
import type { Task } from "../services/tasks";
import type { TasksCore } from "./tasks-scope";

export interface CiRerunAskDeps {
  svc: TasksCore["svc"];
  broadcast(event: unknown): void;
  /** The repository checkout of a card, the same door the CI phase uses. Absent = nothing to ask. */
  integrationRepo?: (taskId: string) => Promise<string | null>;
  store: ZeroJobRerunStore;
  /** The GitHub calls; the real `gh` port by default. */
  port?: ZeroJobRerunPort;
  /** `owner/name` of a checkout; `gh` by default. */
  repoName?: (repoPath: string) => Promise<string | null>;
}

/**
 * Asks the CI of one card's commit to run again, and says it on the card: one
 * line that gets replaced at every attempt, and a question for a person once the
 * ceiling is spent, because from there nothing moves by itself.
 */
export function createCiRerunAsk(deps: CiRerunAskDeps): (t: Task) => Promise<void> {
  const name = deps.repoName ?? (async (repoPath: string) => {
    const got = await githubPort().repo(repoPath);
    return got.ok ? got.value : null;
  });
  return async function askCiToRunAgain(t: Task): Promise<void> {
    if (!deps.integrationRepo || !t.deliveryCommit) return;
    const repoPath = await deps.integrationRepo(t.id).catch(() => null);
    if (!repoPath) return;
    const repo = await name(repoPath).catch(() => null);
    if (!repo) return;
    const short = t.deliveryCommit.slice(0, 8);
    const out = await rerunZeroJobRuns({
      taskId: t.id, repo, commit: t.deliveryCommit,
      port: deps.port ?? realZeroJobRerunPort(), store: deps.store,
    }).catch((err) => { console.warn(`[ci-rerun] ${t.id.slice(0, 8)}: rilancio non chiesto:`, err); return null; });
    if (!out) return;
    if (out.kind === "rerun" && out.runs.length) {
      console.warn(`[ci-rerun] ${t.id.slice(0, 8)}: ${out.runs.length} run a zero job rilanciate (${out.tries}/${ZERO_JOB_RERUN_MAX})`);
      try {
        deps.svc.addComment({
          taskId: t.id, author: "system", kind: "service", replaces: "CI senza job: rilanciata",
          content: `CI senza job: rilanciata su \`${short}\` (tentativo ${out.tries} di ${ZERO_JOB_RERUN_MAX}). ` +
            "Appena dà un esito la barra si rimisura e la card atterra con la decisione che era già stata presa.",
        });
        const fresh = deps.svc.get(t.id, { projectId: t.projectId })?.task;
        if (fresh) deps.broadcast({ type: "task:updated", projectId: t.projectId, task: fresh });
      } catch (err) { console.warn(`[ci-rerun] nota non scritta per ${t.id}:`, err); }
    }
    if (out.kind === "capped" && !(t.humanAsk ?? "").trim()) {
      try {
        const asked = deps.svc.update({ taskId: t.id, actor: "human", by: "system", projectId: t.projectId, patch: {
          humanAsk: `La CI non parte su \`${short}\`: ${ZERO_JOB_RERUN_MAX} rilanci e le run chiudono senza nessun job. ` +
            "Guarda il file del workflow su GitHub e decidi se atterrare comunque.",
        } });
        deps.broadcast({ type: "task:updated", projectId: t.projectId, task: asked });
      } catch { /* stays in review either way */ }
    }
  };
}
