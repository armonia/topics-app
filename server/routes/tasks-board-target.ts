/**
 * The board a caller NAMES when opening or moving a card. Any string used to be
 * accepted, so `topics-app` for `topics-app-heb33m` answered ok and the card was
 * born on a board no folder backs: hidden from the others, and parked with
 * «project folder not found» once queued.
 */
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { resolveBoardAlias } from "../lib/board-alias";
import { AUTO_PROJECT_ID, projectIdForPath, UNASSIGNED_PROJECT_ID } from "../services/tasks";
import type { TasksCore } from "./tasks-scope";

export type BoardTarget =
  | { ok: true; boardId: string }
  | { ok: false; code: "unknown_board" | "ambiguous_board"; error: string; boards: string[] };

export function createBoardTarget(
  core: Pick<TasksCore, "opts" | "db">,
  boardIdFromProjectRowId: (projectId: string) => string,
) {
  const { opts, db } = core;

  const paths = (sql: string): string[] => {
    try { return (db.query(sql).all() as Array<{ path: string | null }>).flatMap((r) => r.path ? [r.path] : []); }
    catch { return []; /* reduced schema without that table */ }
  };

  /** Board id to folder name, for the boards a person can pick by name. */
  function namedBoards(listed: string[]): Map<string, string> {
    const generale = opts?.workspaceDir ? join(opts.workspaceDir, "generale") : null;
    const boards = new Map<string, string>();
    for (const raw of [
      ...listed,
      ...paths("SELECT path FROM projects WHERE archived = 0"),
      ...(generale && existsSync(generale) ? [generale] : []),
    ]) {
      if (!raw.startsWith("/")) continue;
      const path = raw.replace(/\/+$/, "") || "/";
      boards.set(projectIdForPath(path), basename(path));
    }
    return boards;
  }

  /**
   * A folder the picker hides (the home, a dot directory) still holds chats and
   * the dispatcher resolves it: its FULL id stays valid, its short name does not.
   */
  function hasHiddenFolder(boardId: string): boolean {
    return [
      ...paths("SELECT DISTINCT project_path AS path FROM topics"),
      ...paths("SELECT DISTINCT cwd AS path FROM terminal_sessions"),
    ].some((path) => projectIdForPath(path) === boardId && existsSync(path));
  }

  return function resolveBoardTarget(raw: string): BoardTarget {
    const id = boardIdFromProjectRowId(resolveBoardAlias(db, raw));
    const pass: BoardTarget = { ok: true, boardId: id };
    if (id === UNASSIGNED_PROJECT_ID || id === AUTO_PROJECT_ID) return pass;
    // No project catalogue wired: nothing to judge the name against.
    if (!opts?.listProjectDirs) return pass;
    let listed: string[] = [];
    try { listed = opts.listProjectDirs(); } catch { return pass; }
    const boards = namedBoards(listed);
    if (boards.has(id)) return pass;
    const name = id.toLowerCase();
    const matches = [...boards].filter(([, folder]) => folder.toLowerCase() === name).map(([boardId]) => boardId);
    if (matches.length === 1) return { ok: true, boardId: matches[0]! };
    if (!matches.length && (opts.acceptUnknownBoards || hasHiddenFolder(id))) return pass;
    const choices = (matches.length ? matches : [...boards.keys()]).sort();
    const why = matches.length ? `"${raw}" matches more than one project` : `"${raw}" is not a known board`;
    return {
      ok: false,
      code: matches.length ? "ambiguous_board" : "unknown_board",
      error: `${why}. Use one of these board ids: ${[...choices, UNASSIGNED_PROJECT_ID].join(", ")}`,
      boards: choices,
    };
  };
}
