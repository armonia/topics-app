/**
 * The board switch "the independent reviewer may give the sight-ok" and its record.
 *
 * The decision lives in `visual-ok-gate.ts` (`delegatedSightOkOf`); this module is its two doors to
 * the database: whether the card's board turned the switch on (`board_workflow_rules`, project row
 * over the global one, off by default) and the trace each delegated close leaves on the card.
 * The trace is a machine note (`review-note`): it never wakes the agent and never counts as a
 * person's word. The list a person rereads is those notes, newest first.
 */
import type { Database } from "bun:sqlite";
import { isAbsolute } from "node:path";
import { GLOBAL_WORKFLOW_SCOPE } from "../../shared/workflow";
import { readWorkflowRules } from "./board-workflow";
import type { DelegatedSightOk, SightOkDelegation } from "./visual-ok-gate";

/** The gate itself, so a route that lands a card takes the gate and its delegation from one place. */
export { sightOkHoldOf } from "./visual-ok-gate";

/** How every delegated-close note opens: the list reads them back by it. */
export const DELEGATED_SIGHT_OK_NOTE = "Ok a vista delegato al revisore indipendente:"; // allow-italian: a note the person reads on the card

const short = (sha: string | null) => (sha ? sha.slice(0, 8) : "?");

/** The note's text: reviewer, verdict, commit, proofs. Same review of the same commit = same text, written once. */
export function delegatedSightOkNote(ok: DelegatedSightOk): string {
  const proofs = ok.proofs.map((p) => p.split("/").pop()).join(", ");
  return `${DELEGATED_SIGHT_OK_NOTE} revisore ${ok.reviewer}, verdetto «${ok.verdict}», CI verde su \`${short(ok.commit)}\`, prove: ${proofs}.`; // allow-italian: a note the person reads on the card
}

interface CommentWriter {
  addComment(a: { taskId: string; author: string; content: string; kind: "review-note"; projectId?: string; media?: string[]; once?: boolean }): unknown;
}

/** The gate's delegation for this database: the switch per board and the trace writer. */
export function sightOkDelegation(db: Database, svc: CommentWriter): SightOkDelegation {
  return {
    enabled: (projectId) => readWorkflowRules(db, projectId).delegatedSightOk,
    record: (taskId, projectId, ok) => {
      svc.addComment({
        taskId, projectId, author: "system", kind: "review-note", once: true,
        content: delegatedSightOkNote(ok),
        media: ok.proofs.filter((p) => isAbsolute(p)),
      });
    },
  };
}

export interface DelegatedSightOkEntry { taskId: string; title: string; note: string; media: string[]; at: string }

/** Every delegated close of a board (all boards for the global scope), newest first. */
export function listDelegatedSightOks(db: Database, projectId: string, limit = 200): DelegatedSightOkEntry[] {
  const all = projectId === GLOBAL_WORKFLOW_SCOPE;
  const rows = db.prepare(
    `SELECT c.task_id, c.content, c.media, c.created_at, t.text FROM task_comments c JOIN tasks t ON t.id = c.task_id
      WHERE c.kind = 'review-note' AND c.author = 'system' AND c.content LIKE ? ${all ? "" : "AND t.project_id = ?"}
      ORDER BY c.created_at DESC LIMIT ?`,
  ).all(...(all ? [`${DELEGATED_SIGHT_OK_NOTE}%`, limit] : [`${DELEGATED_SIGHT_OK_NOTE}%`, projectId, limit])) as Array<{ task_id: string; content: string; media: string | null; created_at: string; text: string }>;
  return rows.map((r) => {
    let media: string[] = [];
    try { media = r.media ? (JSON.parse(r.media) as string[]) : []; } catch { media = []; }
    return { taskId: r.task_id, title: r.text, note: r.content, media, at: r.created_at };
  });
}
