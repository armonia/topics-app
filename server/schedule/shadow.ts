/** Shadow mode (R32): the occurrences a job would have run, written down and never launched. */
import type { Database } from "bun:sqlite";

interface ShadowRunRow {
  id: string; job_id: string; occurrence_key: string; scheduled_for: string; status: "would_run"; created_at: string;
}

/** One `would_run` row per occurrence; an occurrence already written is left alone. Returns how many are new. */
export function recordWouldRun(db: Database, jobId: string, occurrences: Date[], at: Date): number {
  let written = 0;
  for (const occurrence of occurrences) {
    const iso = occurrence.toISOString();
    written += db.prepare(`INSERT INTO scheduled_shadow_runs (id, job_id, occurrence_key, scheduled_for, created_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(job_id, occurrence_key) DO NOTHING`).run(crypto.randomUUID(), jobId, iso, iso, at.toISOString()).changes;
  }
  return written;
}

export function listWouldRun(db: Database, jobId: string, limit = 100): ShadowRunRow[] {
  return db.query("SELECT * FROM scheduled_shadow_runs WHERE job_id = ? ORDER BY scheduled_for DESC LIMIT ?").all(jobId, limit) as ShadowRunRow[];
}
