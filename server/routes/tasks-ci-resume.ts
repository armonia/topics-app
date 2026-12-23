import { STAGE_CI } from "../../shared/workflow";
import type { createCiPhase } from "./tasks-ci-phase";

type Phase = ReturnType<typeof createCiPhase>;
type Deps = Parameters<typeof createCiPhase>[0];

/**
 * The `before` queue lives in memory and a restart drops it, while the card keeps its `ci` stage and its
 * land decision on disk. Every such card that is in no queue goes back through the same door a card
 * returning to review uses (`returnToCiPhase`, with its approved-commit guard): the queue then reads the
 * outcome GitHub already holds (green lands, red goes back to the agent with the failed tests).
 * Returns how many cards were put back.
 */
export async function resumeCiQueueOf(ctx: {
  deps: Deps;
  boardCiMode: Phase["boardCiMode"];
  queued: (projectId: string, taskId: string) => boolean;
  bounceRed: Phase["bounceRed"];
  returnToCiPhase: Phase["returnToCiPhase"];
}): Promise<number> {
  const { deps } = ctx;
  let rows: Array<{ id: string; project_id: string }> = [];
  try { rows = deps.db.query("SELECT id, project_id FROM tasks WHERE archived = 0 AND status = 'review' AND stage = ? AND land_intent IS NOT NULL").all(STAGE_CI) as typeof rows; } catch { return 0; }
  let resumed = 0;
  for (const r of rows) {
    if (ctx.boardCiMode(r.project_id) !== "before") continue;
    if (ctx.queued(r.project_id, r.id)) continue;
    const t = deps.svc.get(r.id, { projectId: r.project_id })?.task;
    if (!t || !t.deliveryCommit || (t.humanAsk ?? "").trim() || deps.cardTurnIsLive(t)) continue;
    // A red already on the card goes back to its agent; a missing or running verdict is measured by the queue.
    if (t.checksState === "fail") { if (await ctx.bounceRed(r.project_id, r.id)) { resumed += 1; continue; } }
    // A land that is open or waits on GitHub (merge queue, CI) is already handled: queueing it again would
    // land or measure it once per sweep.
    const ticket = deps.landStatus?.(r.id);
    if (ticket && (ticket.phase !== "settled" || ticket.outcome === "waiting")) continue;
    // A commit other than the approved one is not landed blindly.
    const where = await ctx.returnToCiPhase(r.project_id, r.id);
    if (where === "no" || where === "person") continue;
    if (where === "auto") await deps.tryAutoLand(r.project_id, r.id);
    console.warn(`[ci-phase] ${r.id.slice(0, 8)} era in fase CI prima del riavvio: ripresa (${where})`);
    resumed += 1;
  }
  return resumed;
}
