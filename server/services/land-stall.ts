/**
 * The one rule for "the land keeps waiting on something it cannot fix": a land
 * that judged nothing (a base it could not fetch, a bar with no verdict yet) is
 * retried, but not forever. Same shape as the integration queue's `MAX_SILENT`:
 * a streak per card, cleared by any land that got past the wait, and once it
 * exceeds `maxRounds` rounds or `maxMs` since its first round the caller hands
 * the card to a person, with `rounds` and `since` in the reason.
 */
import type { Task } from "./tasks";

export type StallRound = { retry: true } | { retry: false; rounds: number; since: number };

export function createLandStall(cap: { maxRounds?: number; maxMs?: number }) {
  const streak = new Map<string, { rounds: number; since: number }>();
  const maxRounds = cap.maxRounds ?? Infinity;
  const maxMs = cap.maxMs ?? Infinity;

  /** Records one land: `stalled: false` clears the streak, `true` adds a round and says whether to retry. */
  function round(taskId: string, stalled: boolean, now = Date.now()): StallRound {
    if (!stalled) { streak.delete(taskId); return { retry: true }; }
    const cur = streak.get(taskId) ?? { rounds: 0, since: now };
    cur.rounds += 1;
    if (cur.rounds >= maxRounds || now - cur.since >= maxMs) {
      streak.delete(taskId);
      return { retry: false, rounds: cur.rounds, since: cur.since };
    }
    streak.set(taskId, cur);
    return { retry: true };
  }

  /** Cards no longer in review start clean. */
  function keepOnly(ids: ReadonlySet<string>): void {
    for (const id of [...streak.keys()]) if (!ids.has(id)) streak.delete(id);
  }

  return { round, keepOnly };
}

/** `since` as the hour a person reads in the reason. */
export const clock = (ms: number) => new Date(ms).toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit" });

/** The land stops retrying: the decision goes back to a person, with the reason in front. */
export function landHandToPerson(
  svc: { setLandIntent(a: { taskId: string; who: null }): unknown; update(a: { taskId: string; actor: "human"; by: string; projectId: string; patch: { humanAsk: string } }): Task },
  broadcast: (msg: { type: "task:updated"; projectId: string; task: Task }) => void,
) {
  return (projectId: string, taskId: string, why: string): void => {
    try {
      svc.setLandIntent({ taskId, who: null });
      const asked = svc.update({ taskId, actor: "human", by: "system", projectId, patch: { humanAsk: `Land fermo: ${why.slice(0, 220)}` } });
      broadcast({ type: "task:updated", projectId, task: asked });
    } catch (err) { console.warn(`[land] ${taskId.slice(0, 8)} non restituita a una persona:`, err); }
  };
}

/** Why a never-measured card gets no bar queued (`unmeasuredInReview` said no): the real reason of the refusal. */
export function barNotQueuedWhy(t: Pick<Task, "humanAsk" | "deliveryBranch">): string {
  if ((t.humanAsk ?? "").trim()) return "la card ha già una domanda per una persona, la barra non si accoda";
  return !t.deliveryBranch ? "la card non ha un ramo consegnato da misurare" : "la barra non si accoda su questa card";
}
