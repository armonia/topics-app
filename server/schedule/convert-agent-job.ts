/**
 * Turns an existing `agent` job into a recurring agent card job (SCHED-12).
 *
 * Only on a board a person confirmed. The same row is rewritten: the id, the schedule, the policy, the
 * delivery (its recipients) and every run stay as they are; the action keeps the prompt and the model. A
 * `command` job, and an agent job that runs as a registry agent, are never converted.
 */
import type { Database } from "bun:sqlite";
import { projectIdForPath } from "../../shared/board-base";
import type { AgentJobAction, CardJobAction } from "./store";

export class ConvertError extends Error {}

/** A board id is the hash of its project path (what the picker sends); a registered project row id counts too. */
function boardExists(db: Database, boardId: string): boolean {
  if (db.query("SELECT 1 FROM projects WHERE id = ?").get(boardId)) return true;
  const rows = db.query("SELECT path FROM projects WHERE path IS NOT NULL").all() as Array<{ path: string }>;
  return rows.some((row) => projectIdForPath(row.path) === boardId);
}

export function convertAgentJobToCard(db: Database, jobId: string, confirmedProjectId: string | null | undefined, now = new Date()): CardJobAction {
  const projectId = confirmedProjectId?.trim();
  if (!projectId) throw new ConvertError("Name the destination board to convert this job.");
  if (!boardExists(db, projectId)) throw new ConvertError("The destination board does not exist.");
  const row = db.query("SELECT name, action_json FROM scheduled_jobs WHERE id = ? AND deleted_at IS NULL").get(jobId) as { name: string; action_json: string } | null;
  if (!row) throw new ConvertError("Job not found.");
  const current = JSON.parse(row.action_json) as { kind: string };
  if (current.kind !== "agent") throw new ConvertError("Only an agent job becomes a card job.");
  if (db.query("SELECT 1 FROM scheduled_job_runs WHERE job_id = ? AND status IN ('pending', 'starting', 'running') LIMIT 1").get(jobId)) {
    throw new ConvertError("A run of this job is in flight: convert it when it ends.");
  }
  const agent = current as AgentJobAction;
  // A card is dispatched in its board's worktree: it cannot run as a registry agent yet, so that job stays an agent job.
  if (agent.agentId) throw new ConvertError(`This job runs as the registry agent "${agent.agentId}": a card cannot run a registry agent yet, so it stays an agent job.`);
  const action: CardJobAction = {
    kind: "card", text: row.name, status: "todo", labels: [], prompt: agent.prompt,
    ...(agent.model ? { model: agent.model } : {}),
  };
  db.query("UPDATE scheduled_jobs SET action_json = ?, project_id = ?, updated_at = ? WHERE id = ?")
    .run(JSON.stringify(action), projectId, now.toISOString(), jobId);
  return action;
}
