/**
 * SQL persistence layer for the `worktrees` table (migration 017).
 *
 * Same shape as `project-store.ts`: pure data access, factory closes
 * over a Database. Routes call this directly for reads and through
 * `WorktreeManager` for the materialise side-effects.
 *
 * Status state machine (set by the manager, observed by everyone):
 *
 *   pending ─→ ready    (git worktree add succeeded)
 *           └→ error    (git failed; row preserved with errorMessage)
 *
 * The row is created upfront in `pending` so the WS broadcast can reach
 * the UI before the disk operation completes.
 */

import type { Database } from "bun:sqlite";
import type { Worktree, WorktreeSource } from "../types";
import { randomUUID } from "node:crypto";

type StoredWorktree = Worktree & { archivedCheckoutRef?: string };

export class WorktreeNameConflictError extends Error {
  constructor(public readonly projectId: string, public readonly name: string) {
    super(`Worktree name '${name}' already in use for project ${projectId}`);
    this.name = "WorktreeNameConflictError";
  }
}

export class WorktreePathConflictError extends Error {
  constructor(public readonly absPath: string) {
    super(`Worktree path already in use: ${absPath}`);
    this.name = "WorktreePathConflictError";
  }
}

export interface WorktreeStore {
  create(input: {
    projectId: string;
    name: string;
    branchName: string | null;
    baseRef: string | null;
    mode: "branch" | "reuse" | "detached";
    absPath: string;
    /** Who made the checkout (migration 20261124120000); omitted = `topics`, the column default. */
    source?: WorktreeSource;
    /** The creator's session: its id or its transcript path. */
    sessionRef?: string | null;
  }): Worktree;
  get(id: string): StoredWorktree | null;
  getByName(projectId: string, name: string): Worktree | null;
  /** The worktree checked out AT this absolute path, if any (`abs_path` is
   *  UNIQUE, so this is a lookup and never a choice). It is how a directory
   *  answers "which project is this, and which branch am I on" for callers
   *  that only ever see a cwd: a sub-agent's isolation, the branch a parent
   *  reads back, the sweep's live-session guard. */
  getByAbsPath(absPath: string): Worktree | null;
  list(opts?: {
    projectId?: string;
    status?: "pending" | "ready" | "error";
  }): StoredWorktree[];
  /** Returns the set of names already used for a project (for the naming generator). */
  listNamesForProject(projectId: string): Set<string>;
  update(
    id: string,
    patch: Partial<{
      name: string;
      branchName: string | null;
      baseRef: string | null;
      isPushed: boolean;
      branchRenamed: boolean;
      status: "pending" | "ready" | "error";
      errorMessage: string | null;
      /** Only a by-hand move of a checkout changes where it lives (`worktree-relocate.ts`). */
      absPath: string;
    }>,
  ): Worktree | null;
  delete(id: string): boolean;
}

export function createWorktreeStore(db: Database): WorktreeStore {
  const stmts = {
    insert: db.prepare(`
      INSERT INTO worktrees
        (id, project_id, name, branch_name, base_ref, mode, abs_path,
         is_pushed, branch_renamed, status, error_message, created_at, updated_at)
      VALUES
        ($id, $project_id, $name, $branch_name, $base_ref, $mode, $abs_path,
         0, 0, 'pending', NULL, $created_at, $updated_at)
    `),
    getById: db.prepare(`SELECT * FROM worktrees WHERE id = ?`),
    getByName: db.prepare(
      `SELECT * FROM worktrees WHERE project_id = ? AND name = ?`,
    ),
    getByAbsPath: db.prepare(`SELECT * FROM worktrees WHERE abs_path = ?`),
    listAll: db.prepare(`SELECT * FROM worktrees ORDER BY updated_at DESC`),
    listByProject: db.prepare(
      `SELECT * FROM worktrees WHERE project_id = ? ORDER BY updated_at DESC`,
    ),
    listByStatus: db.prepare(
      `SELECT * FROM worktrees WHERE status = ? ORDER BY updated_at DESC`,
    ),
    listByProjectStatus: db.prepare(
      `SELECT * FROM worktrees WHERE project_id = ? AND status = ? ORDER BY updated_at DESC`,
    ),
    listNamesForProject: db.prepare(
      `SELECT name FROM worktrees WHERE project_id = ?`,
    ),
    deleteRow: db.prepare(`DELETE FROM worktrees WHERE id = ?`),
  };
  // Prepared on first use: an older schema (hand-written test tables) has no such columns,
  // and only a row made by another creator ever writes them.
  let setOrigin: ReturnType<typeof db.prepare> | null = null;

  function rowToWorktree(row: any): StoredWorktree {
    return {
      id: row.id,
      projectId: row.project_id,
      name: row.name,
      branchName: row.branch_name ?? null,
      baseRef: row.base_ref ?? null,
      mode: row.mode,
      absPath: row.abs_path,
      ...(row.archived_checkout_ref ? { archivedCheckoutRef: row.archived_checkout_ref } : {}),
      isPushed: row.is_pushed === 1,
      branchRenamed: row.branch_renamed === 1,
      status: row.status,
      errorMessage: row.error_message ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      source: (row.source ?? "topics") as WorktreeSource,
      sessionRef: row.session_ref ?? null,
    };
  }

  return {
    create({ projectId, name, branchName, baseRef, mode, absPath, source, sessionRef }) {
      const now = new Date().toISOString();
      const id = randomUUID();
      try {
        stmts.insert.run({
          $id: id,
          $project_id: projectId,
          $name: name,
          $branch_name: branchName,
          $base_ref: baseRef,
          $mode: mode,
          $abs_path: absPath,
          $created_at: now,
          $updated_at: now,
        });
      } catch (err: any) {
        const msg = String(err?.message || "");
        if (msg.includes("UNIQUE") && msg.includes("worktrees.abs_path")) {
          throw new WorktreePathConflictError(absPath);
        }
        if (msg.includes("UNIQUE") && msg.includes("idx_worktrees_project_name")) {
          throw new WorktreeNameConflictError(projectId, name);
        }
        // SQLite UNIQUE INDEX errors mention the index name; fall through
        // for other constraint violations.
        throw err;
      }
      if ((source && source !== "topics") || sessionRef) {
        setOrigin ??= db.prepare(`UPDATE worktrees SET source = ?, session_ref = ? WHERE id = ?`);
        setOrigin.run(source ?? "topics", sessionRef ?? null, id);
      }
      const row = stmts.getById.get(id);
      if (!row) throw new Error("Worktree insert succeeded but row missing");
      return rowToWorktree(row);
    },
    get(id) {
      const row = stmts.getById.get(id);
      return row ? rowToWorktree(row) : null;
    },
    getByName(projectId, name) {
      const row = stmts.getByName.get(projectId, name);
      return row ? rowToWorktree(row) : null;
    },
    getByAbsPath(absPath) {
      const row = stmts.getByAbsPath.get(absPath);
      return row ? rowToWorktree(row) : null;
    },
    list(opts) {
      let stmt: ReturnType<typeof db.prepare>;
      let params: unknown[] = [];
      if (opts?.projectId && opts?.status) {
        stmt = stmts.listByProjectStatus;
        params = [opts.projectId, opts.status];
      } else if (opts?.projectId) {
        stmt = stmts.listByProject;
        params = [opts.projectId];
      } else if (opts?.status) {
        stmt = stmts.listByStatus;
        params = [opts.status];
      } else {
        stmt = stmts.listAll;
      }
      return (stmt.all(...(params as any[])) as any[]).map(rowToWorktree);
    },
    listNamesForProject(projectId) {
      const rows = stmts.listNamesForProject.all(projectId) as { name: string }[];
      return new Set(rows.map((r) => r.name));
    },
    update(id, patch) {
      const existing = stmts.getById.get(id) as any;
      if (!existing) return null;
      const now = new Date().toISOString();
      const next = {
        name: patch.name ?? existing.name,
        branch_name:
          patch.branchName !== undefined ? patch.branchName : existing.branch_name,
        base_ref:
          patch.baseRef !== undefined ? patch.baseRef : existing.base_ref,
        is_pushed:
          patch.isPushed !== undefined ? (patch.isPushed ? 1 : 0) : existing.is_pushed,
        branch_renamed:
          patch.branchRenamed !== undefined
            ? patch.branchRenamed
              ? 1
              : 0
            : existing.branch_renamed,
        status: patch.status ?? existing.status,
        abs_path: patch.absPath ?? existing.abs_path,
        error_message:
          patch.errorMessage !== undefined
            ? patch.errorMessage
            : existing.error_message,
      };
      try {
        db.prepare(
          `UPDATE worktrees SET name = ?, branch_name = ?, base_ref = ?, is_pushed = ?, branch_renamed = ?, status = ?, abs_path = ?, error_message = ?, updated_at = ? WHERE id = ?`,
        ).run(
          next.name,
          next.branch_name,
          next.base_ref,
          next.is_pushed,
          next.branch_renamed,
          next.status,
          next.abs_path,
          next.error_message,
          now,
          id,
        );
      } catch (err: any) {
        const msg = String(err?.message || "");
        if (
          msg.includes("UNIQUE") &&
          msg.includes("idx_worktrees_project_name")
        ) {
          throw new WorktreeNameConflictError(existing.project_id, next.name);
        }
        throw err;
      }
      const row = stmts.getById.get(id);
      return row ? rowToWorktree(row) : null;
    },
    delete(id) {
      // A reaped worktree takes its checkout away, but NOT the conversation: the
      // transcript lives under ~/.claude/projects and the CLI resumes a session by
      // id from any cwd (measured on 2.1.322). The FK nulls topics.worktree_id, so
      // the next turn spawns in the project folder and `--resume`s the same
      // session. Forgetting the row here used to restart the chat from the DB
      // recap, dropping the model's memory (card 50c80423).
      const result = stmts.deleteRow.run(id);
      return result.changes > 0;
    },
  };
}
