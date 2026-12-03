/** While two schedulers coexist (R33), an id that lives in Topics is managed here and nowhere else. */
import type { Database } from "bun:sqlite";

/** True when a job with this id exists in Topics and is not deleted. */
export function ownedByTopics(db: Database, id: string): boolean {
  return db.query("SELECT 1 FROM scheduled_jobs WHERE id = ? AND deleted_at IS NULL").get(id) !== null;
}

/** The error an old route answers: it says where the job lives now. */
export function ownedByTopicsMessage(id: string): string {
  return `Job ${id} runs in Topics: manage it at /api/scheduled-jobs/${encodeURIComponent(id)}.`;
}
