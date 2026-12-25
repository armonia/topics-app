/**
 * The answer for a card this session's board does not hold (KANBAN-OTHER-BOARD-CARD-01).
 *
 * A bare "task not found" made a card closed on another project read as
 * vanished. The status stays 404 (the board has no such card, and `review_task`
 * relies on it to look further), but the words say where the card is. Nothing of
 * its content is returned and no write is opened.
 */
import type { Database } from "bun:sqlite";
import { resolveTaskIdRef } from "../lib/task-id-prefix";
import { projectIdForPath, type TaskService } from "../services/tasks";

interface OtherBoardDeps {
  db: Database;
  svc: TaskService;
  json: (body: unknown, status?: number) => Response;
}

/** A board id is not `projects.id`: it is derived from the folder (`<basename>-<hash>`). */
function boardName(db: Database, boardId: string): string {
  const rows = db.query("SELECT name, path FROM projects").all() as Array<{ name: string | null; path: string | null }>;
  const hit = rows.find((p) => p.path && projectIdForPath(p.path) === boardId);
  return hit?.name || boardId.replace(/-[a-z0-9]{5,7}$/, "");
}

/** `ref` is a full or short id the session's own board did not match. */
export function answerMissingCard({ db, svc, json }: OtherBoardDeps, ref: string): Response {
  const hit = resolveTaskIdRef(db, ref);
  if ("conflict" in hit) return json(hit.conflict, 409);
  const task = svc.get(hit.id)?.task;
  if (!task) return json({ error: "task not found", code: "not_found" }, 404);
  const status = `${task.status}${task.archived ? ", archived" : ""}`;
  return json({
    error: `card ${task.id} is not on this project's board: it exists in project «${boardName(db, task.projectId)}», status ${status}. From this session you can neither read its thread nor change it`,
    code: "other_project",
  }, 404);
}
