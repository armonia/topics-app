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

export interface ListFilter { clauses: string[]; params: any[] }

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
 * which hands them over already sorted and stops at the Nth.
 */
export type FamilyBinding = "list" | "json";

export function createListFilter(db: Database, idParam: (ids: Iterable<string>) => string) {
  /**
   * The rows `list` would return, as SQL: every cut except the cap on `done`.
   * `null` = an empty `ids` set, which answers "no rows" without a query.
   */
  return function listFilter(input: ListTasksInput, family: FamilyBinding = "list"): ListFilter | null {
    const clauses: string[] = [input.archived === true ? "archived = 1" : "archived = 0"];
    const params: any[] = [];
    if (input.scope === "project") {
      if (!input.projectId) throw new TaskServiceError("invalid_input", "scope=project requires projectId");
      const boards = input.includeChildBoards ? mergedBoardIds(loadFamilyRows(db), input.projectId) : [input.projectId];
      if (boards.length > 1 && family === "json") {
        clauses.push("project_id IN (SELECT value FROM json_each(?))");
        params.push(idParam(boards));
      } else if (boards.length > 1) {
        clauses.push(`project_id IN (${boards.map(() => "?").join(", ")})`);
        params.push(...boards);
      } else {
        clauses.push("project_id = ?");
        params.push(input.projectId);
      }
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
    return { clauses, params };
  };
}
