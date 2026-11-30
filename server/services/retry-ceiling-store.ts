/**
 * The "commit / tries / at" shape a retry ceiling keeps on a card, backed by
 * three columns of `tasks` so the count survives a restart. Two callers
 * (`tasks-review-sweep.ts`'s remeasure cap, `ci-zero-job-rerun.ts`'s rerun cap)
 * keep an independent column triple for the same reason — a card remeasured
 * and a card whose CI is asked to run again are different ceilings — so only
 * the SQL is shared here, not the column names.
 */
import type { Database } from "bun:sqlite";

export interface RetryCeilingRecord { commit: string; at: number; tries: number }
export interface RetryCeilingStore {
  get(taskId: string): RetryCeilingRecord | undefined;
  set(taskId: string, rec: RetryCeilingRecord): void;
}

/** `columns.commit/tries/at` name the three `tasks` columns this ceiling owns. */
export function sqliteRetryCeilingStore(db: Database, columns: { commit: string; tries: string; at: string }): RetryCeilingStore {
  return {
    get: (id) => {
      // `commit` is a reserved word in SQLite, hence the alias.
      const r = db.query(`SELECT ${columns.commit} AS lastCommit, ${columns.tries} AS tries, ${columns.at} AS at FROM tasks WHERE id = ?`)
        .get(id) as { lastCommit: string | null; tries: number; at: number } | null;
      return r?.lastCommit ? { commit: r.lastCommit, tries: r.tries, at: r.at } : undefined;
    },
    set: (id, rec) => {
      db.run(`UPDATE tasks SET ${columns.commit} = ?, ${columns.tries} = ?, ${columns.at} = ? WHERE id = ?`, [rec.commit, rec.tries, rec.at, id]);
    },
  };
}
