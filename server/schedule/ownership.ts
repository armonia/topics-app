/** While two schedulers coexist (R33), an id that lives in Topics is managed here and nowhere else. */
import type { Database } from "bun:sqlite";

/** True when a job with this id exists in Topics and is not deleted and not on trial (a shadow job stays with the external engine, R33). */
export function ownedByTopics(db: Database, id: string): boolean {
  return db.query("SELECT 1 FROM scheduled_jobs WHERE id = ? AND deleted_at IS NULL AND shadow = 0").get(id) !== null;
}

/** True when the Topics copy of this id is switched on for real: only then does an old route refuse to start a second engine (AUTO-06). */
export function runningInTopics(db: Database, id: string): boolean {
  return db.query("SELECT 1 FROM scheduled_jobs WHERE id = ? AND deleted_at IS NULL AND shadow = 0 AND enabled = 1").get(id) !== null;
}

/** The error an old route answers: it says where the job lives now. */
export function ownedByTopicsMessage(id: string): string {
  return `Job ${id} runs in Topics: manage it at /api/scheduled-jobs/${encodeURIComponent(id)}.`;
}
