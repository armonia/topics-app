/**
 * A recurring agent card that only reports closes itself (SCHED-11).
 *
 * The board's "waiting for you" list is for a question or a decision a person must give. A card born from a
 * recurring agent job (a `card` job with a `prompt`) that delivers a summary with no question and no code
 * is a report: the system closes it with the summary as its proof, so it never sits in review.
 */
import type { Database } from "bun:sqlite";

interface ReportDelivery {
  /** The card was born from a recurring agent job. */
  fromAgentRecurrence: boolean;
  /** A question for a person written by the agent (its `human_ask` or one in the thread); not the board's fallback line. */
  hasRealQuestion: boolean;
  /** The delivery carries code (a branch or a commit is already known). */
  hasCode: boolean;
  /** The summary the agent delivered: it becomes the closing proof. */
  summary: string | null | undefined;
}

/** Pure rule: true when the system closes the card instead of leaving it in review. */
function reportRuleCloses(d: ReportDelivery): boolean {
  return d.fromAgentRecurrence && !d.hasRealQuestion && !d.hasCode && !!d.summary?.trim();
}

/** True when the card was made by an occurrence of a `card` job that carries a prompt. */
function bornFromAgentRecurrence(db: Database, taskId: string): boolean {
  // A database without the scheduling tables (a narrow test schema) has no recurrence to be born from.
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'scheduled_job_runs'").get()) return false;
  const row = db.query(`SELECT j.action_json AS action FROM scheduled_job_runs r JOIN scheduled_jobs j ON j.id = r.job_id
    WHERE r.task_id = ? LIMIT 1`).get(taskId) as { action: string } | null;
  if (!row) return false;
  try {
    const action = JSON.parse(row.action) as { kind?: string; prompt?: unknown };
    return action.kind === "card" && typeof action.prompt === "string" && action.prompt.trim() !== "";
  } catch { return false; }
}

/** The rule read on the card as it stands after its move to review. */
export function reportClosesItself(db: Database, taskId: string, d: Pick<ReportDelivery, "hasRealQuestion" | "summary">): boolean {
  const code = db.query("SELECT delivery_commit, delivery_branch FROM tasks WHERE id = ?").get(taskId) as { delivery_commit: string | null; delivery_branch: string | null } | null;
  return reportRuleCloses({ ...d, fromAgentRecurrence: bornFromAgentRecurrence(db, taskId), hasCode: !!(code?.delivery_commit || code?.delivery_branch) });
}
