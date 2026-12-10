/**
 * The three hooks the engine fallback reads from the board and the database:
 * which cards are a client's, in which order the engines are tried, and where
 * the "model before the move" survives a restart. Boot spreads this into the
 * dispatcher; the tests build the dispatcher with the same function.
 */
import type { Database } from "bun:sqlite";
import type { DispatcherDeps } from "./task-dispatcher-types";
import type { TaskService } from "./tasks-service-types";

export interface FallbackMove { from: string | null; engine: "claude" | "codex"; to: string; effort?: string | null }
export interface FallbackMoveStore {
  list(): Map<string, FallbackMove>;
  set(taskId: string, move: FallbackMove): void;
  delete(taskId: string): void;
}

export function createFallbackMoveStore(db: Database, now: () => string = () => new Date().toISOString()): FallbackMoveStore {
  return {
    list() {
      const out = new Map<string, FallbackMove>();
      const rows = db.query("SELECT task_id, from_model, engine, to_model, effort FROM task_fallback_moves").all() as
        Array<{ task_id: string; from_model: string | null; engine: "claude" | "codex"; to_model: string; effort: string | null }>;
      for (const r of rows) out.set(r.task_id, { from: r.from_model, engine: r.engine, to: r.to_model, effort: r.effort });
      return out;
    },
    set(taskId, m) {
      db.run("INSERT OR REPLACE INTO task_fallback_moves (task_id, from_model, engine, to_model, effort, moved_at) VALUES (?, ?, ?, ?, ?, ?)",
        [taskId, m.from, m.engine, m.to, m.effort ?? null, now()]);
    },
    delete(taskId) { db.run("DELETE FROM task_fallback_moves WHERE task_id = ?", [taskId]); },
  };
}

export function fallbackHooks(db: Database, svc: Pick<TaskService, "getBoardSettings">):
  Pick<DispatcherDeps, "isClientCard" | "fallbackOrder" | "fallbackMoves"> {
  return {
    isClientCard: (task) => svc.getBoardSettings(task.projectId).dispatchClientBoard,
    fallbackOrder: (task) => svc.getBoardSettings(task.projectId).dispatchFallbackOrder,
    fallbackMoves: createFallbackMoveStore(db),
  };
}
