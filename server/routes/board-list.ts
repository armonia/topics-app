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
 *  - `?from=N` asks for one page (FEEDCOST-06). The pages walk the list above
 *    first (the HEAD, `headEnd` rows of it), then the closed cards the cap left
 *    out, newest first: a board stops at `headEnd` and asks on for the rest.
 *  - Every row goes through `toProjectListTask`, which drops the fields no reader
 *    takes off this list (`shared/board-feed.ts`, guarded by
 *    `tests/unit/board-feed-fields.test.ts`).
 */
import type { TaskService } from "../services/tasks-service-types";
import type { ListTasksInput } from "../services/task-shapes";
import type { TaskStatus } from "../../shared/board-base";
import { toProjectListTask } from "../../shared/board-feed";
import { parseFrom, takePage } from "../../shared/list-page";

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
  /** The page to answer; absent = the whole list at once. */
  from?: number;
}

export interface BoardListBody {
  tasks: object[];
  doneTotal?: number;
  /** Paged only: where the following page starts, null on the last one. */
  next?: number | null;
  /** Paged only: the offset past which the rows are older closed cards. */
  headEnd?: number;
}

export function boardListBody(svc: TaskService, q: BoardListQuery): BoardListBody {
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
  const doneTotal = q.doneLimit === undefined ? undefined : svc.countDone(input);
  const count = doneTotal === undefined ? {} : { doneTotal };
  if (q.from === undefined) return { tasks, ...count };

  const headEnd = tasks.length;
  // `doneLimit=0` has no older closed cards to walk: its pages end with the open ones.
  const openOnly = q.doneLimit === 0;
  if (q.from < headEnd || openOnly) {
    const page = takePage(tasks, q.from);
    const older = !openOnly && (doneTotal ?? 0) > tasks.filter((t) => t.status === "done").length;
    return { tasks: page.rows, ...count, next: page.next ?? (older ? headEnd : null), headEnd };
  }
  const held = new Set(tasks.map((t) => t.id));
  const closedAt = (t: { completedAt?: string | null; updatedAt: string }) => t.completedAt ?? t.updatedAt;
  const older = svc.list({ ...input, doneLimit: undefined, keepReadDone: false })
    .filter((t) => !held.has(t.id))
    .sort((a, b) => closedAt(b).localeCompare(closedAt(a)))
    .map(toProjectListTask);
  const page = takePage(older, q.from - headEnd);
  return { tasks: page.rows, ...count, next: page.next === null ? null : headEnd + page.next, headEnd };
}

/**
 * `?from=N` of the global feed (FEEDCOST-06): one page, cut in id order so that a
 * card that moves changes its own page and leaves the others a 304. Without it
 * the whole feed, as it always was.
 */
export function feedPage<T extends { id: string }>(tasks: readonly T[], raw: string | null): { tasks: readonly T[]; next?: number | null } {
  const from = parseFrom(raw);
  if (from === undefined) return { tasks };
  const page = takePage([...tasks].sort((a, b) => (a.id < b.id ? -1 : 1)), from);
  return { tasks: page.rows, next: page.next };
}
