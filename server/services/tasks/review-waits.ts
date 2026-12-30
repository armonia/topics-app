/**
 * WHO A REVIEW CARD WAITS FOR, FOR THE READERS OF RAW ROWS (the Plan, its forecast, the machines panel): the answer the
 * card itself carries, so that they never count a card the board says goes on by itself.
 */
import type { Database } from "bun:sqlite";
import { cardWaitsOnPerson } from "../../../shared/review-place-field";
import type { WaitOnPerson } from "../../../shared/waits-on-person";
import { createTaskService } from "../tasks";

/** `otherwise` answers for a card in any other status, and for every card on a database the board cannot list. */
export function reviewWaits(db: Database): (taskId: string, otherwise: () => WaitOnPerson | null) => WaitOnPerson | null {
  const known = new Map<string, WaitOnPerson | null>();
  try {
    for (const t of createTaskService(db).list({ scope: "all", status: "review" })) {
      known.set(t.id, cardWaitsOnPerson(t) ? t.waitOnPerson ?? { reason: "review" } : null);
    }
  } catch (err) { console.warn("[tasks] review cards unread:", (err as Error)?.message || err); }
  return (taskId, otherwise) => { const wait = known.get(taskId); return wait === undefined ? otherwise() : wait; };
}
