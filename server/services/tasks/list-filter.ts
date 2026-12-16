/**
 * The WHERE of a task list, shared by `list` and `countDone` (services/tasks.ts)
 * so the count is of the very rows the list could show.
 */
import type { Database } from "bun:sqlite";
import { isTaskLabel } from "../../../shared/task-labels";
import { mergedBoardIds } from "../../../shared/project-family";
import { loadFamilyRows } from "../project-family-rows";
import type { ListTasksInput } from "../task-shapes";
import { STATUSES, TaskServiceError } from "./shared";
import { HISTORY_CAP } from "../../../shared/task-countdown";

export interface ListFilter {
  clauses: string[];
  params: any[];
  /** The boards a `scope: "project"` filter binds (the family, or the board alone); null otherwise. */
  boards: string[] | null;
}

/** A WHERE and its bound values, ready for `db.query`. */
export interface ListQuery { where: string; params: ListFilter["params"] }

/**
 * How a board family (a parent plus the boards merged into it) reaches SQL.
 *
 * `list` binds the family as one placeholder per board. Measured on the
 * board-list size fixture (9,000 tasks, `ANALYZE tasks` as production runs it):
 * with `IN (SELECT value FROM json_each(?))` the planner cannot see that two
 * boards are a few hundred rows and scans the whole table, 5.8 ms for the list
 * and 5.2 ms for `countDone`; with `IN (?, ?)` it takes idx_tasks_project and
 * idx_tasks_project_status, 1.4 ms and 0.7 ms, same rows.
 *
 * `json` stays for the subselect that caps the `done` cards: there the list form
 * makes the planner read the board's done cards through idx_tasks_project_status
 * and sort them (+2 ms), while `json_each` keeps it on idx_tasks_done_recency,
 * which hands them over already sorted and stops at the Nth. A board alone takes
 * `json` too: `project_id = ?` led to the same sort of every done card, 2.05 ms
 * of the biggest real board (2,136 roots, 2026-12-16) against 0.1 ms. Ties keep
 * their order: both walks hand them over by rowid.
 */
export type FamilyBinding = "list" | "json";

/**
 * The SQL of `list` and `countDone`, built in one place so the query-plan tests
 * (`server/routes/board-list.size.test.ts`) explain the statements the service
 * runs and not a copy of them.
 */
export function createListQueries(db: Database, idParam: (ids: Iterable<string>) => string) {
  /**
   * The rows `list` would return, as SQL: every cut except the cap on `done`.
   * `null` = an empty `ids` set, which answers "no rows" without a query.
   */
  function listFilter(input: ListTasksInput, family: FamilyBinding = "list"): ListFilter | null {
    const clauses: string[] = [input.archived === true ? "archived = 1" : "archived = 0"];
    const params: any[] = [];
    let bound: string[] | null = null;
    if (input.scope === "project") {
      if (!input.projectId) throw new TaskServiceError("invalid_input", "scope=project requires projectId");
      const boards = input.includeChildBoards ? mergedBoardIds(loadFamilyRows(db), input.projectId) : [input.projectId];
      if (family === "json") {
        clauses.push("project_id IN (SELECT value FROM json_each(?))");
        params.push(idParam(boards));
      } else if (boards.length > 1) {
        clauses.push(`project_id IN (${boards.map(() => "?").join(", ")})`);
        params.push(...boards);
      } else {
        clauses.push("project_id = ?");
        params.push(input.projectId);
      }
      bound = boards;
    }
    // A STATUS THAT DOES NOT EXIST IS AN ERROR, NOT AN EMPTY BOARD. The routes
    // used to pass `?status=` through as it came, so `?status=in-progress`
    // reached SQL as a literal that matches nothing and the client got a 200
    // with zero cards: an empty board is a plausible answer, so the typo never
    // showed. The gate sits HERE because it is the one door every route takes.
    if (input.status !== undefined) {
      if (!STATUSES.includes(input.status)) {
        throw new TaskServiceError("invalid_input", `invalid status "${input.status}"`);
      }
      clauses.push("status = ?");
      params.push(input.status);
    }
    // AUTHORISATION REACHES SQL. The guest feed used to hydrate EVERY task of
    // the database and then keep the two shared ones. An empty set = no rows,
    // answered without a query: `IN ()` is not valid SQL.
    if (input.ids) {
      if (input.ids.length === 0) return null;
      clauses.push("id IN (SELECT value FROM json_each(?))");
      params.push(idParam(input.ids));
    }
    // "Roots" means three different things depending on who asks, and they
    // live together here because the cut is one:
    //
    //  - ARCHIVE: a task with no parent is a root; so is a step archived on its
    //    own under a parent still alive, the root of what was archived. With the
    //    literal `parent_task_id IS NULL` it would be the one row no list shows,
    //    neither the board nor the archive. Children of an archived task stay
    //    out: restoring the parent brings them back.
    //  - BOARD FEED (`includeOrphanSubtasks`): the roots PLUS the steps that are
    //    nobody's checklist any more, read on the direct parent: closed,
    //    archived, or gone. A step already `done` stays out: a finished step is
    //    history, not a dead end.
    //  - DISPATCHER: the literal filter, and it stays literal. There `rootsOnly`
    //    is a safety rule, not a reading one.
    if (input.rootsOnly) {
      clauses.push(
        input.archived === true
          ? "(parent_task_id IS NULL OR parent_task_id IN (SELECT id FROM tasks WHERE archived = 0))"
          : input.includeOrphanSubtasks
          ? `(parent_task_id IS NULL OR (status != 'done' AND NOT EXISTS (
               SELECT 1 FROM tasks p
                WHERE p.id = tasks.parent_task_id AND p.archived = 0 AND p.status != 'done')))`
          : "parent_task_id IS NULL",
      );
    }
    // Labels in AND, through idx_task_labels_label rather than a LIKE on a
    // string: `bugfix-ui` must not match `bugfix`.
    const wantedLabels = (input.labels ?? []).filter(isTaskLabel);
    if (wantedLabels.length) {
      clauses.push(
        `id IN (SELECT task_id FROM task_labels WHERE label IN (${wantedLabels.map(() => "?").join(", ")})
                 GROUP BY task_id HAVING COUNT(DISTINCT label) = ?)`,
      );
      params.push(...wantedLabels, wantedLabels.length);
    }
    return { clauses, params, boards: bound };
  }

  /**
   * The last HISTORY_CAP closed cards with agent time of each board, as SQL: the
   * cards a working card's countdown estimates from (`estimatesByProject`, same
   * order). One `ORDER BY ... LIMIT` per board, which idx_tasks_agent_history
   * hands over already sorted, so each stops at the Nth. It was one
   * ROW_NUMBER() over every closed card of the family with agent time, all of
   * them read and sorted to keep 50 per board: 2.1 ms of the list on the
   * biggest real board (1,324 such cards, 2026-12-16). Same cards. Without a
   * project scope (no caller today) it keeps that window.
   */
  function historyCut(input: ListTasksInput, boards: string[] | null, doneWhere: string, doneParams: unknown[]): ListFilter {
    const order = "ORDER BY completed_at IS NULL, completed_at DESC, kanban_order ASC";
    if (!boards) {
      return {
        clauses: [`id IN (SELECT id FROM (
              SELECT id, ROW_NUMBER() OVER (PARTITION BY project_id ${order}) AS nth
                FROM tasks WHERE ${doneWhere} AND agent_ms > 0) WHERE nth <= ?)`],
        params: [...doneParams, HISTORY_CAP],
        boards,
      };
    }
    const parts: string[] = [];
    const params: unknown[] = [];
    for (const board of boards) {
      const one = listFilter({ ...input, projectId: board, includeChildBoards: false })!;
      parts.push(`SELECT id FROM (SELECT id FROM tasks WHERE ${[...one.clauses, "status = 'done'", "agent_ms > 0"].join(" AND ")}
               ${order} LIMIT ?)`);
      params.push(...one.params, HISTORY_CAP);
    }
    return { clauses: [`id IN (${parts.join(" UNION ALL ")})`], params, boards };
  }

  return {
    /**
     * The WHERE and ORDER BY of `list`, the cap on `done` included. `null` = no rows.
     *
     * The cap (see ListTasksInput.doneLimit) is a subselect and not a slice in
     * JS: rows dropped here are rows SQLite never hydrates and the wire never
     * carries. For the project board (`keepReadDone`) the subselect repeats
     * EVERY cut of this list, so it picks the N most recent among the rows the
     * list would return: with only the project id, a merged child board lost
     * all its closed cards and the done steps the roots cut drops ate into the
     * N. It binds the family through json_each (see FamilyBinding). Every other
     * caller keeps main's plain cap.
     */
    list(input: ListTasksInput): (ListQuery & { order: string }) | null {
      const filter = listFilter(input);
      if (!filter) return null;
      const { clauses, params } = filter;
      if (input.doneLimit !== undefined && input.doneLimit >= 0 && !input.keepReadDone) {
        // The global feed, the guest feed and the coordinator list keep the cap
        // they always had, byte for byte: the N most recent done rows of the
        // archive cut (and of the project), BEFORE the roots, ids and status cuts.
        // Done steps therefore count against N there (9 of 120 on the real
        // database, 2026-12-16); changing that is a change of those feeds, not
        // of the project board this cap was built for.
        const plain = [input.archived === true ? "archived = 1" : "archived = 0", "status = 'done'"];
        const plainParams: unknown[] = [];
        if (input.scope === "project" && input.projectId) {
          plain.push("project_id = ?");
          plainParams.push(input.projectId);
        }
        clauses.push(`(status != 'done' OR id IN (
            SELECT id FROM tasks WHERE ${plain.join(" AND ")}
             ORDER BY COALESCE(completed_at, updated_at) DESC LIMIT ?))`);
        params.push(...plainParams, input.doneLimit);
      } else if (input.doneLimit !== undefined && input.doneLimit >= 0) {
        const { clauses: doneClauses, params: doneParams, boards } = listFilter(input, "json")!;
        // The steps' subselect binds the family as a list: with json_each the planner scans the table.
        const { clauses: openClauses, params: openParams } = listFilter(input)!;
        const doneWhere = [...doneClauses, "status = 'done'"].join(" AND ");
        const history = historyCut(input, boards, doneWhere, doneParams);
        const stepsWhere = [...openClauses, "status != 'done'", "parent_task_id IS NOT NULL"].join(" AND ");
        // Besides the N most recent, a closed card rides whatever its age when the board reads it
        // with Done hidden, so the board shows what it showed with every closed card loaded:
        //  - its delivery never reached main: the Delivery control lists it. Same test as the
        //    client's `showsLandingDebt` (shared/board-questions.ts); a JS `!!''` is false.
        //  - it is the parent of an open step on the list: the step's card names it.
        //  - it is one of its project's last HISTORY_CAP closed cards with agent time: the
        //    countdown of a working card estimates from those (`estimatesByProject`, same order).
        clauses.push(
          `(status != 'done' OR id IN (
              SELECT id FROM tasks WHERE ${doneWhere}
               ORDER BY COALESCE(completed_at, updated_at) DESC LIMIT ?)
            OR (landing_state = 'unlanded' AND delivery_commit IS NOT NULL AND delivery_commit != '')
            OR id IN (SELECT parent_task_id FROM tasks WHERE ${stepsWhere})
            OR ${history.clauses[0]})`,
        );
        params.push(...doneParams, input.doneLimit, ...openParams, ...history.params);
      }
      // project scope -> board order (status then kanban_order); global feed -> recency.
      const order = input.scope === "all" ? "updated_at DESC" : "kanban_order ASC";
      return { where: `WHERE ${clauses.join(" AND ")}`, params, order };
    },

    /** The WHERE of `countDone`: the done rows `list` would return without a cap. */
    countDone(input: ListTasksInput): ListQuery | null {
      const filter = listFilter({ ...input, doneLimit: undefined });
      if (!filter) return null;
      return { where: `WHERE ${[...filter.clauses, "status = 'done'"].join(" AND ")}`, params: filter.params };
    },
  };
}
