/**
 * node-late-comment.ts — a person's comment written after a node run's brief was cut.
 *
 * The brief is the thread at the moment the run was created, and the node has no road
 * to take a later comment into a live run. The lane cancels such a run and requeues
 * the card, so the new run's brief carries the comment.
 */
import { isMachineNote, isPersonSpeech, PARKED_STOPPED } from "../../shared/board";
import type { NodeSlot, RemoteNodeHost } from "./task-dispatcher-remote-node";

export const NODE_COMMENT_NOTE = "Il tuo commento è arrivato alla corsa nuova";

/**
 * True when a person wrote after `briefedAt`. `isPersonSpeech` (`shared/board-questions.ts`)
 * is the same predicate `personSpokeSinceReview` uses (`auto-land.ts`): it drops a
 * status/service row, a `quiet` annotation nobody addressed to the agent (KANBAN-133's
 * own queue-hold rewrite loops through this gate every few minutes and must never relaunch
 * a run on its own note), and anyone but `user`/`guest`. A comment signed `user` can still be
 * the MACHINE's own narration (the Stop button's note, written under the human's name so the
 * status trail reads right) — `isMachineNote` tells those apart from words a person actually typed.
 */
export function hasLatePersonComment(
  comments: ReadonlyArray<{ author: string; kind?: string; quiet?: boolean | null; content: string; createdAt: string }>,
  briefedAt: string,
): boolean {
  const cut = Date.parse(briefedAt);
  return comments.some((c) => isPersonSpeech(c) && !isMachineNote(c.content) && Date.parse(c.createdAt) > cut);
}

/** A Stop parked the card on purpose (`backlog` + `PARKED_STOPPED`): a standing decision, not a brief to answer. */
function isParked(task: { status?: string; dispatchState?: string | null } | null | undefined): boolean {
  return !!task && (task.status === "backlog" || task.dispatchState === PARKED_STOPPED);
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
) {
  const { svc, log, inFlight, releaseAndEmit } = host;
  const client = () => host.client!;
  const requeued = new Set<string>();

  return {
    /**
     * Cancels the run and requeues the card after a person's late comment, or (`answersWait`) for answers this node
     * cannot take into the live run; true when the slot was freed.
     */
    async requeue(taskId: string, node: NodeSlot, answersWait = false): Promise<boolean> {
      const got = svc.get(taskId);
      // A delegated run is cancelled and relaunched with the same brief, so it would never carry the comment.
      if (node.delegation) return false;
      if (!answersWait && (!node.briefedAt || !hasLatePersonComment(got?.comments ?? [], node.briefedAt))) return false;
      // A person who pressed Stop parked the card on purpose; a NEW late comment on an already-parked
      // card must not relaunch it either — Stop is a standing decision, not a brief to answer.
      if (isParked(got?.task)) return false;
      try { await client().cancelRun({ baseUrl: node.baseUrl, token: node.token, runId: node.runId, delegation: node.delegation }); }
      catch (err) { log(`nodo: la corsa ${node.runId} non si è cancellata dopo un commento`, err); return false; }
      // Stop-then-Start can both land while `cancelRun` is in the air, binding the card to a
      // BRAND NEW run before this one comes back: that new run's own `inFlight` bookkeeping
      // must never be torn down or requeued a second time here, so the slot still has to point
      // at the exact run we just cancelled before touching it.
      const stillOnThisRun = inFlight.get(taskId);
      if (!stillOnThisRun || stillOnThisRun.node?.runId !== node.runId) return false;
      lastNodeRun.delete(taskId);
      inFlight.delete(taskId);
      // Stop can land while `cancelRun` is in the air: re-read the card before relaunching it, or
      // a park the human asked for gets undone by a cancel that was already running when they clicked.
      const after = svc.get(taskId)?.task;
      if (!after || after.status !== "in_progress" || isParked(after)) return false;
      // The note names the NEW run, so `writeNote` runs once that run exists.
      requeued.add(taskId);
      try { releaseAndEmit({ taskId, requeue: true, rollbackAttempt: true }); }
      catch (err) { log(`nodo: la card ${taskId} non è tornata in coda dopo un commento`, err); }
      return true;
    },
    /** One service note per replaced run, on a replacement slot. */
    writeNote(taskId: string): void {
      if (!requeued.delete(taskId)) return;
      try {
        svc.addComment({
          taskId, author: "system", kind: "service",
          replaces: NODE_COMMENT_NOTE,
          content: `${NODE_COMMENT_NOTE}.`,
        });
      } catch { /* best-effort */ }
    },
  };
}
