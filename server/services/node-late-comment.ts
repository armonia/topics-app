/**
 * node-late-comment.ts — a person's comment written after a node run's brief was cut.
 *
 * The brief is the thread at the moment the run was created, and the node has no road
 * to take a later comment into a live run. The lane cancels such a run and requeues
 * the card, so the new run's brief carries the comment.
 */
import { isMachineNote, PARKED_STOPPED } from "../../shared/board";
import type { NodeSlot, RemoteNodeHost } from "./task-dispatcher-remote-node";

export const NODE_COMMENT_NOTE = "Il tuo commento è arrivato alla corsa nuova";

/**
 * True when a person (not the system, the dispatcher, an agent or a service row) wrote after
 * `briefedAt`. A comment signed `user` can still be the MACHINE's own narration (the Stop
 * button's note, written under the human's name so the status trail reads right) —
 * `isMachineNote` tells those apart from words a person actually typed.
 */
export function hasLatePersonComment(
  comments: ReadonlyArray<{ author: string; kind?: string; content: string; createdAt: string }>,
  briefedAt: string,
  isAgent: (author: string) => boolean,
): boolean {
  const cut = Date.parse(briefedAt);
  return comments.some((c) =>
    (c.kind ?? "comment") === "comment" && c.author !== "system" && c.author !== "dispatcher"
    && !isAgent(c.author) && !isMachineNote(c.content) && Date.parse(c.createdAt) > cut);
}

/**
 * `briefedAt` on the NodeSlot is the instant the brief was cut, taken just before the thread is read:
 * a person's comment dated after it is not in the brief. If that run has not delivered, the node never
 * saw the comment, and the node has no road to take one into a live run (create, read and cancel only).
 * So `requeue` cancels the run and sends the card back, and the new run's brief is cut from the thread now.
 */
export function createLateCommentGate(
  host: RemoteNodeHost,
  lastNodeRun: { delete(taskId: string): void },
  isAgent: (author: string) => boolean,
) {
  const { svc, log, inFlight, releaseAndEmit } = host;
  const client = () => host.client!;
  const requeued = new Set<string>();

  return {
    /** Cancels the run and requeues the card after a person's late comment; true when the slot was freed. */
    async requeue(taskId: string, node: NodeSlot): Promise<boolean> {
      const got = svc.get(taskId);
      // A delegated run is cancelled and relaunched with the same brief, so it would never carry the comment.
      if (node.delegation || !node.briefedAt || !hasLatePersonComment(got?.comments ?? [], node.briefedAt, isAgent)) return false;
      // A person who pressed Stop parked the card on purpose (`backlog` + `PARKED_STOPPED`): that note
      // is filtered out above by `isMachineNote`, but a NEW late comment on an already-parked card must
      // not relaunch it either — Stop is a standing decision, not a brief to answer.
      if (got?.task && (got.task.status === "backlog" || got.task.dispatchState === PARKED_STOPPED)) return false;
      try { await client().cancelRun({ baseUrl: node.baseUrl, token: node.token, runId: node.runId, delegation: node.delegation }); }
      catch (err) { log(`nodo: la corsa ${node.runId} non si è cancellata dopo un commento`, err); return false; }
      lastNodeRun.delete(taskId);
      inFlight.delete(taskId);
      // The note names the NEW run, so `writeNote` runs once that run exists.
      requeued.add(taskId);
      try { releaseAndEmit({ taskId, requeue: true, rollbackAttempt: true }); }
      catch (err) { log(`nodo: la card ${taskId} non è tornata in coda dopo un commento`, err); }
      return true;
    },
    /** One service note per replaced run, on a replacement slot. */
    writeNote(taskId: string, runId: string): void {
      if (!requeued.delete(taskId)) return;
      try {
        svc.addComment({
          taskId, author: "system", kind: "service",
          replaces: NODE_COMMENT_NOTE,
          content: `${NODE_COMMENT_NOTE} \`${runId.slice(0, 8)}\`.`,
        });
      } catch { /* best-effort */ }
    },
  };
}
