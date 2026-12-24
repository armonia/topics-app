import type { Database } from "bun:sqlite";
import type { ServiceOpts, TaskService } from "../tasks";
import type { createTasksShared } from "./shared";
import { estimateBasis, HISTORY_CAP } from "../../../shared/task-countdown";
import { estimatePlan } from "../../../shared/work-measure";

/** The open stretch is booked this often: what a crash can lose. */
export const WORK_BOOK_EVERY_MS = 60_000;

/**
 * A stretch nobody booked for this long was not work: the machine slept, or the
 * server was gone. The caller that KNOWS the run went on elsewhere says so
 * (`wentOn`), and then it counts whole.
 */
export const WORK_GAP_MS = 5 * 60_000;

interface ClockRow {
  id: string; project_id: string; agent_ms: number | null; agent_tokens: number | null;
  work_since: string | null; work_held_at: string | null;
  estimate_first_ms: number | null; estimate_revise_at_ms: number | null; estimate_revised_ms: number | null;
}

type WorkClockMethods = Pick<TaskService, "startWork" | "bookWork" | "holdWork" | "stopWork" | "stopForgottenWork" | "workClockOf">;

/**
 * THE CLOCK OF A CARD: how long its agent worked, true while it works.
 *
 * One stretch is open at a time (`work_since`). It is booked into `agent_ms` as
 * it goes, not at the end of the turn: `agent_ms + (now - work_since)` is right
 * at any moment, for whoever reads the row, and a turn that dies loses at most
 * a minute. Booking touches neither `updated_at` nor the feed: the sum does not
 * change, so there is nothing to tell. Unless the stretch is thrown away: then
 * every window still counts from its start, and the card is handed back to be sent.
 */
export function createWorkClockMethods(db: Database, _opts: ServiceOpts, shared: ReturnType<typeof createTasksShared>): WorkClockMethods {
  const { getTaskRow, now, rowToTask } = shared;

  function clockRow(taskId: string): ClockRow | null {
    return db.prepare(
      `SELECT id, project_id, agent_ms, agent_tokens, work_since, work_held_at,
              estimate_first_ms, estimate_revise_at_ms, estimate_revised_ms FROM tasks WHERE id = ?`,
    ).get(taskId) as ClockRow | null;
  }

  function mark(taskId: string, at: string, kind: "estimate" | "revision" | "hold" | "resume", workedMs: number, reason: string, estimateMs: number | null = null): void {
    db.prepare("INSERT INTO task_work_marks (task_id, at, kind, worked_ms, estimate_ms, reason) VALUES (?, ?, ?, ?, ?, ?)")
      .run(taskId, at, kind, workedMs, estimateMs, reason);
  }

  /** Books the open stretch up to `at`; the clock then runs from `next` (null = stopped). Returns the work done, and whether the stretch was thrown away. */
  function book(row: ClockRow, at: string, next: string | null, wentOn: boolean): { worked: number; dropped: boolean } {
    const before = row.agent_ms ?? 0;
    const stretch = row.work_since ? Math.max(0, Date.parse(at) - Date.parse(row.work_since)) : 0;
    const worked = before + (wentOn || stretch <= WORK_GAP_MS ? stretch : 0);
    db.prepare("UPDATE tasks SET agent_ms = ?, work_since = ? WHERE id = ?").run(worked, next, row.id);
    const due = row.estimate_revise_at_ms;
    if (due !== null && before < due && worked >= due) mark(row.id, at, "revision", worked, "still-running", row.estimate_revised_ms);
    return { worked, dropped: worked - before < stretch };
  }

  /**
   * The estimate a card leaves with, from the closed cards of its project as
   * they are now. Only at its first start: a card that already worked left
   * before anybody wrote one, and it is not made up afterwards.
   */
  function writeEstimate(row: ClockRow, at: string): void {
    if (row.estimate_first_ms !== null || (row.agent_ms ?? 0) > 0 || (row.agent_tokens ?? 0) > 0) return;
    const done = db.prepare(
      `SELECT agent_ms AS agentMs FROM tasks
        WHERE project_id = ? AND archived = 0 AND status = 'done' AND agent_ms > 0
        ORDER BY completed_at IS NULL, completed_at DESC, kanban_order ASC LIMIT ?`,
    ).all(row.project_id, HISTORY_CAP) as Array<{ agentMs: number }>;
    const basis = estimateBasis(done);
    if (!basis) return;
    const plan = estimatePlan(basis);
    db.prepare("UPDATE tasks SET estimate_first_ms = ?, estimate_revise_at_ms = ?, estimate_revised_ms = ? WHERE id = ? AND estimate_first_ms IS NULL")
      .run(plan.firstMs, plan.reviseAtMs, plan.revisedMs, row.id);
    mark(row.id, at, "estimate", 0, `closed-cards:${basis.historyMs.length}`, plan.firstMs);
  }

  const inOne = <T>(fn: () => T): T => db.transaction(fn)();
  const card = (taskId: string) => rowToTask(getTaskRow(taskId));

  return {
    startWork({ taskId, reason = "next-turn", underWay = false }) {
      const row = clockRow(taskId);
      if (!row) return null;
      return inOne(() => {
        const at = now();
        // Already running (a turn reattached after a restart): the same stretch goes on.
        if (row.work_since) return book(row, at, at, false).dropped ? card(taskId) : null;
        const worked = row.agent_ms ?? 0;
        // Two minutes counted of a run that lasted ten, held against an estimate, read as a record.
        if (!underWay) writeEstimate(row, at);
        db.prepare("UPDATE tasks SET work_since = ?, work_held_at = NULL, work_hold_reason = NULL WHERE id = ?").run(at, taskId);
        if (worked > 0 || row.work_held_at) mark(taskId, at, "resume", worked, reason);
        return card(taskId);
      });
    },

    bookWork({ taskId, wentOn = false }) {
      const row = clockRow(taskId);
      if (!row?.work_since) return null;
      const at = now();
      if (Date.parse(at) - Date.parse(row.work_since) < WORK_BOOK_EVERY_MS) return null;
      return inOne(() => (book(row, at, at, wentOn).dropped ? card(taskId) : null));
    },

    holdWork({ taskId, reason }) {
      const row = clockRow(taskId);
      if (!row?.work_since) return null;
      return inOne(() => {
        const at = now();
        const { worked } = book(row, at, null, false);
        db.prepare("UPDATE tasks SET work_held_at = ?, work_hold_reason = ? WHERE id = ?").run(at, reason, taskId);
        mark(taskId, at, "hold", worked, reason);
        return card(taskId);
      });
    },

    stopWork({ taskId, lastAliveAt }) {
      const row = clockRow(taskId);
      if (!row || (!row.work_since && !row.work_held_at)) return null;
      return inOne(() => {
        const at = now();
        // The end is only seen now, but the run says when it last moved: nothing after that was work.
        const ended = lastAliveAt != null && row.work_since
          ? new Date(Math.min(Date.parse(at), Math.max(lastAliveAt, Date.parse(row.work_since)))).toISOString()
          : at;
        book(row, ended, null, lastAliveAt != null);
        db.prepare("UPDATE tasks SET work_held_at = NULL, work_hold_reason = NULL WHERE id = ?").run(taskId);
        return card(taskId);
      });
    },

    workClockOf(taskId) {
      const row = clockRow(taskId);
      if (!row?.work_since && !row?.work_held_at) return null;
      return { bookedMs: row.agent_ms ?? 0, since: row.work_since, held: row.work_held_at !== null };
    },

    stopForgottenWork(running) {
      const rows = db.prepare(
        `SELECT id FROM tasks WHERE (work_since IS NOT NULL OR work_held_at IS NOT NULL)
          AND NOT (status = 'in_progress' AND (node_run_open = 1 OR COALESCE(work_hold_reason, '') IN ('question', 'permission')))`,
      ).all() as Array<{ id: string }>;
      return rows.filter((r) => !running(r.id)).flatMap((r) => this.stopWork({ taskId: r.id }) ?? []);
    },
  };
}
