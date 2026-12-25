/**
 * A remembered delivery sent back through the router, and what happens when it
 * is refused with nobody waiting for the answer.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { mintSessionToken, SESSION_TOKEN_HEADER } from "../lib/session-token";
import { topicsHome } from "../services/daemon-state";
import { bouncesSinceHuman, DELIVERY_REFUSED_NOTE, MAX_AUTO_BOUNCES, RED_BOUNCE_NOTE } from "../services/red-bounce";
import type { TasksCore, TasksLate } from "./tasks-scope";

export function createDeliveryReissue(
  core: TasksCore,
  deps: {
    tasksRouter: TasksLate["tasksRouter"];
    forgetDeliveryMemo(taskId: string): void;
    forgetChecksWait(taskId: string): void;
    stillDelivering(taskId: string): boolean;
  },
) {
  const { svc, dispatcher, broadcastToAll } = core;
  const { tasksRouter, forgetDeliveryMemo, forgetChecksWait, stillDelivering } = deps;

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

  /**
   * A DELIVERY REFUSED WITH NOBODY LISTENING. The agent was answered 202 and
   * ended its turn, so the refusal is written on the card and the card's agent
   * is woken with it. Capped like every automatic send-back: past the cap the
   * card is parked for a person.
   */
  async function refuseDelivery(taskId: string, resp: Response): Promise<void> {
    forgetDeliveryMemo(taskId);
    forgetChecksWait(taskId);
    if (!stillDelivering(taskId)) return;
    const refusal = (await resp.json().catch(() => null)) as { error?: string; code?: string } | null;
    const error = refusal?.error ?? `HTTP ${resp.status}`;
    try {
      const got = svc.get(taskId);
      if (!got) return;
      const done = bouncesSinceHuman(got.comments);
      // The red of the checks is already on the thread, written by the round.
      const note = refusal?.code === "review_needs_green_checks"
        ? `${RED_BOUNCE_NOTE} (${done + 1} di ${MAX_AUTO_BOUNCES}): comando e log sono nei check della card.` // allow-italian: board notes are written in Italian like every other service comment
        : `${DELIVERY_REFUSED_NOTE} (${done + 1} di ${MAX_AUTO_BOUNCES}): ${error}`;
      const exhausted = done >= MAX_AUTO_BOUNCES;
      svc.addComment({ taskId, author: "system", kind: "comment", content: exhausted ? `${DELIVERY_REFUSED_NOTE}: ${error}` : note });
      if (exhausted) svc.release({ taskId, requeue: false, parkState: "failed", reason: `La consegna è stata rifiutata ${MAX_AUTO_BOUNCES} volte di fila: serve una persona.` }); // allow-italian: board notes are written in Italian like every other service comment
      const t = svc.get(taskId)?.task;
      if (t) broadcastToAll({ type: "task:updated", projectId: t.projectId, task: t });
      if (!exhausted) await dispatcher?.resume(taskId, `${note}\n\n${error}`);
    } catch (err) {
      console.warn(`[Tasks] rifiuto della consegna di ${taskId.slice(0, 8)} non recapitato:`, err);
    }
  }

  return { reissueDelivery, refuseDelivery, isReissue, isBeingReissued };
}
