/**
 * A remembered delivery sent back through the router, and what happens when it
 * is refused with nobody waiting for the answer.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { mintSessionToken, SESSION_TOKEN_HEADER } from "../../scripts/lib/bridge/session-token";
import { topicsHome } from "../../scripts/lib/state/daemon-state";
import { bouncesSinceHuman, DELIVERY_REFUSED_NOTE, MAX_AUTO_BOUNCES, RED_BOUNCE_NOTE } from "../services/red-bounce";
import type { TasksCore, TasksLate } from "./tasks-scope";

export function createDeliveryReissue(
  core: TasksCore,
  deps: {
    tasksRouter: TasksLate["tasksRouter"];
    forgetDeliveryMemo(taskId: string): void;
    forgetChecksWait(taskId: string): void;
  },
) {
  const { svc, dispatcher, broadcastToAll } = core;
  const { tasksRouter, forgetDeliveryMemo, forgetChecksWait } = deps;

  /** Cards whose remembered PATCH this server is sending back to itself right now. */
  const inFlightReissues = new Set<string>();
  const reissueContext = new AsyncLocalStorage<true>();
  const isReissue = () => reissueContext.getStore() === true;
  const isBeingReissued = (taskId: string) => inFlightReissues.has(taskId);

  /** The remembered PATCH, sent back through the router's own front door. The
   *  leg is short: nobody is waiting on this answer, the card and the thread are. */
  function reissueDelivery(taskId: string, pathname: string, body: Record<string, unknown>, why: string): void {
    const url = new URL(`http://localhost${pathname}`);
    // The coordinator must prove who it is here too (provenGlobalOrchestrator): the
    // remembered PATCH already passed that proof, so the server re-signs it for the same
    // session. Session routes stay tokenless as before: anonymous, not refused.
    const coordinator = pathname.match(/^\/api\/orchestrator-sessions\/([^/]+)\//)?.[1];
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (coordinator) headers[SESSION_TOKEN_HEADER] = mintSessionToken(topicsHome(), decodeURIComponent(coordinator));
    const req = new Request(url, {
      method: "PATCH", headers,
      body: JSON.stringify({ ...body, legMs: 1_000 }),
    });
    inFlightReissues.add(taskId);
    reissueContext.run(true, () => tasksRouter(req, url, pathname, "PATCH"))
      .then(async (resp) => {
        console.log(`[Tasks] consegna di ${taskId.slice(0, 8)} completata dal server (${why}): HTTP ${resp?.status ?? "nessuna risposta"}`);
        if (resp && resp.status >= 400) await refuseDelivery(taskId, resp);
      })
      .catch((err) => console.warn(`[Tasks] consegna di ${taskId.slice(0, 8)}: il PATCH riemesso dal server è fallito:`, err))
      .finally(() => inFlightReissues.delete(taskId));
  }

  /** `resume` only wakes a card in progress, bound to a chat and not taken by a person. */
  function canWake(taskId: string): boolean {
    try {
      const task = svc.get(taskId)?.task;
      return !!dispatcher && task?.status === "in_progress" && !!task.assignedTopicId && !svc.agentBarred(taskId);
    } catch { return false; }
  }

  /** What the 202 may promise: past the bounce cap a refusal parks the card instead. */
  function wakesOnRefusal(taskId: string): boolean {
    return canWake(taskId) && bouncesSinceHuman(svc.get(taskId)?.comments ?? []) < MAX_AUTO_BOUNCES;
  }

  /**
   * A DELIVERY REFUSED WITH NOBODY LISTENING. The agent was answered 202 and
   * ended its turn, so the reason is always written on the card. A card that can
   * be woken gets its agent back, capped like every automatic send-back: past
   * the cap it is parked for a person. Any other card stays where it is.
   */
  async function refuseDelivery(taskId: string, resp: Response): Promise<void> {
    forgetDeliveryMemo(taskId);
    forgetChecksWait(taskId);
    const refusal = (await resp.json().catch(() => null)) as { error?: string; code?: string } | null;
    const error = refusal?.error ?? `HTTP ${resp.status}`;
    try {
      const got = svc.get(taskId);
      if (!got) return;
      const wake = canWake(taskId);
      const done = bouncesSinceHuman(got.comments);
      const exhausted = wake && done >= MAX_AUTO_BOUNCES;
      // The red of the checks is already on the thread, written by the round.
      const red = refusal?.code === "review_needs_green_checks";
      const why = red ? "i check sono rossi, comando e log sono nei check della card." : error; // allow-italian: board notes are written in Italian like every other service comment
      const round = `(${done + 1} di ${MAX_AUTO_BOUNCES})`; // allow-italian: board notes are written in Italian like every other service comment
      const note = !wake || exhausted
        ? `${DELIVERY_REFUSED_NOTE}: ${why}`
        : red
          ? `${RED_BOUNCE_NOTE} ${round}: comando e log sono nei check della card.` // allow-italian: board notes are written in Italian like every other service comment
          : `${DELIVERY_REFUSED_NOTE} ${round}: ${error}`;
      svc.addComment({ taskId, author: "system", kind: "comment", content: note });
      if (exhausted) svc.release({ taskId, requeue: false, parkState: "failed", reason: `La consegna è stata rifiutata ${MAX_AUTO_BOUNCES} volte di fila: serve una persona.` }); // allow-italian: board notes are written in Italian like every other service comment
      const t = svc.get(taskId)?.task;
      if (t) broadcastToAll({ type: "task:updated", projectId: t.projectId, task: t });
      if (wake && !exhausted) await dispatcher?.resume(taskId, `${note}\n\n${error}`);
    } catch (err) {
      console.warn(`[Tasks] rifiuto della consegna di ${taskId.slice(0, 8)} non recapitato:`, err);
    }
  }

  return { reissueDelivery, refuseDelivery, wakesOnRefusal, isReissue, isBeingReissued };
}
