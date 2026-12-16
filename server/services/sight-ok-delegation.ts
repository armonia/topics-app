/**
 * The audit trail of a sight-ok given by an independent reviewer instead of a person.
 *
 * Every delegated close leaves ONE review-note on the card, starting with `DELEGATED_NOTE_HEAD`, naming the
 * reviewer, the verdict and the proofs. `listDelegatedSightApprovals` reads them back so a person can reread all of
 * them in one list.
 */
import type { Database } from "bun:sqlite";
import type { DelegatedSightOk } from "./visual-ok-gate";

export const DELEGATED_NOTE_HEAD = "Ok a vista delegato"; // allow-italian: the text a person reads on the card

interface DelegationSvc {
  getBoardSettings(projectId: string): { delegateSightOk?: boolean };
  get(taskId: string, o?: { projectId?: string }): { comments?: ReadonlyArray<{ kind?: string | null; content?: string | null }> } | undefined | null;
  addComment(a: { taskId: string; author: string; content: string; kind: "review-note"; projectId?: string }): unknown;
}

/** The `delegation` argument of `sightOkHoldOf` for one card: the board's switch plus the trace writer. */
export function sightDelegationFor(svc: DelegationSvc, projectId: string, taskId: string): { enabled: boolean; trace: (d: DelegatedSightOk) => void } {
  let enabled = false;
  try { enabled = !!svc.getBoardSettings(projectId).delegateSightOk; } catch { /* no settings row: off */ }
  return {
    enabled,
    trace: (d) => {
      const marker = `[verdict:${d.verdictId ?? d.reviewer}]`;
      const seen = svc.get(taskId, { projectId })?.comments?.some((c) => c.kind === "review-note" && (c.content ?? "").includes(marker));
      if (seen) return;
      svc.addComment({
        taskId, projectId, author: "system", kind: "review-note",
        content: `${DELEGATED_NOTE_HEAD}: ha rivisto ${d.reviewer}, verdetto «unire», prove: ${d.proofs.map((p) => p.split("/").pop()).join(", ")} ${marker}`,
      });
    },
  };
}

export interface DelegatedSightOkRow { taskId: string; text: string; note: string; at: string }

/** Every delegated close of a board, newest first. */
export function listDelegatedSightApprovals(db: Database, projectId: string): DelegatedSightOkRow[] {
  const rows = db.prepare(
    `SELECT t.id AS taskId, t.text AS text, c.content AS note, c.created_at AS at
       FROM task_comments c JOIN tasks t ON t.id = c.task_id
      WHERE t.project_id = ? AND c.kind = 'review-note' AND c.content LIKE ?
      ORDER BY c.created_at DESC`,
  ).all(projectId, `${DELEGATED_NOTE_HEAD}%`) as DelegatedSightOkRow[];
  return rows;
}
