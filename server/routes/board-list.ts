/**
 * GET /api/boards/:projectId/tasks - the rows a project board draws.
 *
 * WHY IT HAS ITS OWN SHAPE. Measured on 2026-12-15 against the real database
 * (8,964 tasks): the topics-app board answered 5,188,823 bytes for 2,102 rows,
 * 2,041 of them `done`, p95 618 ms on the Mac and 858 ms from the Mac to a
 * remote primary. The global feed had been capped for the same reason months
 * earlier (`DONE_FEED_LIMIT`), the project list never was.
 *
 *  - `?doneLimit=N` keeps the N most recently closed cards and leaves every
 *    other status whole; the answer then carries `doneTotal`, so the board can
 *    say how many older ones it is not showing and fetch them on request.
 *    Without the parameter the list is complete, as it always was: an older
 *    client that does not know about the cap keeps every card it had.
 *  - `&doneOrigins=1` adds `doneOrigins`: the closed cards grouped by origin, so the
 *    origin chips count the whole board with only the capped rows on the wire.
 *  - Every row goes through `toProjectListTask`, which drops the fields no reader
 *    takes off this list (`shared/board-feed.ts`, guarded by
 *    `tests/unit/board-feed-fields.test.ts`).
 */
import type { DoneOrigin, TaskService } from "../services/tasks-service-types";
import type { ListTasksInput } from "../services/task-shapes";
import type { TaskStatus } from "../../shared/board-base";
import { toProjectListTask } from "../../shared/board-feed";

/** The highest cap a caller may ask for; above it, ask for the whole list. */
const MAX_DONE_LIMIT = 5000;

/** `?doneLimit=` as a cap, or undefined for "the whole list" (absent or not a number). */
export function parseDoneLimit(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) return undefined;
  return Math.min(n, MAX_DONE_LIMIT);
}

export interface BoardListQuery {
  projectId: string;
  status: TaskStatus | undefined;
  labels: ListTasksInput["labels"];
  archived: boolean;
  doneLimit: number | undefined;
  /** `?doneOrigins=1`: also say where the closed cards come from, for the board's origin chips. */
  doneOrigins?: boolean;
}

export function boardListBody(svc: TaskService, q: BoardListQuery): { tasks: object[]; doneTotal?: number; doneOrigins?: DoneOrigin[] } {
  // Root tasks only: a step never renders as its own card (drawer tree), plus
  // the orphan steps whose parent closed, which nobody would reach otherwise.
  const input: ListTasksInput = {
    scope: "project", projectId: q.projectId, status: q.status, rootsOnly: true,
    includeOrphanSubtasks: true,
    // The parent's board also shows the projects merged into it.
    includeChildBoards: true,
    labels: q.labels,
    archived: q.archived,
    // `doneLimit=0` asks for the open cards alone (the composer's card picker):
    // none of the closed cards the board reads past the cap rides there.
    doneLimit: q.doneLimit, keepReadDone: (q.doneLimit ?? 0) > 0,
  };
  const tasks = svc.list(input).map(toProjectListTask);
  if (q.doneLimit === undefined) return { tasks };
  const doneTotal = svc.countDone(input);
  return q.doneOrigins ? { tasks, doneTotal, doneOrigins: svc.doneOrigins(input) } : { tasks, doneTotal };
}
