/**
 * CHECK-05: a card whose checks are green and that nobody is landing. It is the
 * one stall the person used to find by opening the board. Read-only.
 */
import type { Database } from "bun:sqlite";
import { isAgentWorking } from "../../shared/board";
import { SYSTEM_ASK_CLASS } from "../../shared/ask-class";
import { waitOnPerson } from "../../shared/waits-on-person";
import { agentAskInThread, asksOnlyApproval } from "../../shared/workflow";
import type { StuckCard } from "./topics-check";

const HOUR_MS = 3_600_000;

interface ReviewRow {
  id: string; review_at: string | null; checks_at: string | null; dispatch_state: string | null;
  stage: string | null; description: string | null; human_ask: string | null; human_ask_class: string | null;
}

/** Green on the delivered commit, not landed, no land order: the cheap columns decide who gets read further. */
const GREEN_NOT_QUEUED_SQL = `SELECT id, review_at, checks_at, dispatch_state, stage, description, human_ask, human_ask_class FROM tasks
  WHERE status = 'review' AND archived = 0 AND checks_state = 'pass' AND delivery_commit != '' AND checks_commit = delivery_commit
    AND land_intent IS NULL AND COALESCE(landing_state, '') NOT IN ('landed', 'superseded')`;

export function greenNotQueuedCards(db: Database, now: number, limitHours: number, ownerNames: readonly string[]): StuckCard[] {
  const thread = db.query("SELECT author, content, kind FROM task_comments WHERE task_id = ? ORDER BY created_at, rowid");
  return (db.query(GREEN_NOT_QUEUED_SQL).all() as ReviewRow[]).flatMap((r): StuckCard[] => {
    // Green counts from the later of the two: entering review, or the checks passing.
    const since = Math.max(Date.parse(r.review_at ?? "") || 0, Date.parse(r.checks_at ?? "") || 0);
    const hours = (now - since) / HOUR_MS;
    if (!since || hours < limitHours || isAgentWorking(r.dispatch_state) || r.stage === "human_review") return [];
    // A bare «ok to land?» is the delivery itself, not something the person has to decide. A server-written
    // notice (land failed, CI phase stopped) is not a question either: it is the very stall counted here.
    const ask = r.human_ask_class === SYSTEM_ASK_CLASS ? null : r.human_ask?.trim();
    const wait = waitOnPerson({ status: "review", description: r.description, human_ask: ask && !asksOnlyApproval(ask) ? ask : null, human_ask_class: r.human_ask_class }, [], { ownerNames });
    if (wait && wait.reason !== "review") return [];
    if (agentAskInThread(thread.all(r.id) as { author: string | null; content: string; kind: string | null }[])) return [];
    return [{ id: r.id, status: "review", hours, cause: "green-unqueued" }];
  });
}
