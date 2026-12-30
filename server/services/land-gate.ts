/**
 * The gates of a land, followed by the fresh load of the card: every route that
 * lands or publishes a card runs this exact pair first, and `check:dup` started
 * flagging the copies once a third caller (`tasks-board-feedback.ts`'s publish branch,
 * `board-actions.ts`'s land quick reply) joined the first.
 */
import type { ApprovalCiGate } from "./approval-merge-group-gate";
import type { Task } from "./tasks";

export interface QueueGateDeps {
  checksRedGate(projectId: string, taskId: string, force: unknown): Response | null | Promise<Response | null>;
  /** The merge queue's gate (LAND-33). Absent where the caller already passed it, or composed it above. */
  queueGate?: ApprovalCiGate;
}

export interface LandGateDeps extends QueueGateDeps {
  svc: { get(taskId: string, opts?: { projectId?: string }): { task: Task } | null | undefined };
  json(body: unknown, status?: number): Response;
}

export type QueueGateResult = { response: Response } | { force: unknown; warning: string | null };
export type LandGateResult = { response: Response } | { task: Task; force: unknown; warning: string | null };

/** `force` in the answer is what the land itself must get. */
export async function passQueueGate(deps: QueueGateDeps, projectId: string, taskId: string, force: unknown): Promise<QueueGateResult> {
  const queue = await deps.queueGate?.(projectId, taskId, force);
  if (!queue) return { force, warning: null };
  if (queue.response) return { response: queue.response };
  // Overriding the queue's red is not skipping the land: unless the card's own checks are red too,
  // the request goes the normal road and reaches the queue.
  const queueOnly = queue.queueRedForced && !(await deps.checksRedGate(projectId, taskId, false));
  return { force: queueOnly ? false : force, warning: queue.warning };
}

/** Runs the gates, then reloads the card; `response` is what the caller must return as-is. */
export async function gateThenLoadBeforeLand(deps: LandGateDeps, projectId: string, taskId: string, force: unknown): Promise<LandGateResult> {
  const gate = await deps.checksRedGate(projectId, taskId, force);
  if (gate) return { response: gate };
  const queue = await passQueueGate(deps, projectId, taskId, force);
  if ("response" in queue) return queue;
  const before = deps.svc.get(taskId, { projectId })?.task;
  if (!before) return { response: deps.json({ error: "task not found", code: "not_found" }, 404) };
  return { task: before, ...queue };
}
