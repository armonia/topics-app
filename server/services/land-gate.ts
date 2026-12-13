/**
 * The red-checks gate followed by the fresh load of the card: every route that
 * lands or publishes a card runs this exact pair first, and `check:dup` started
 * flagging the copies once a third caller (`tasks-board.ts`'s publish branch,
 * `board-actions.ts`'s land quick reply) joined the first.
 */
import type { Task } from "./tasks";

export interface LandGateDeps {
  checksRedGate(projectId: string, taskId: string, force: unknown): Response | null | Promise<Response | null>;
  svc: { get(taskId: string, opts?: { projectId?: string }): { task: Task } | null | undefined };
  json(body: unknown, status?: number): Response;
}

export type LandGateResult = { response: Response } | { task: Task };

/** Runs the gate, then reloads the card; `response` is what the caller must return as-is. */
export async function gateThenLoadBeforeLand(deps: LandGateDeps, projectId: string, taskId: string, force: unknown): Promise<LandGateResult> {
  const gate = await deps.checksRedGate(projectId, taskId, force);
  if (gate) return { response: gate };
  const before = deps.svc.get(taskId, { projectId })?.task;
  if (!before) return { response: deps.json({ error: "task not found", code: "not_found" }, 404) };
  return { task: before };
}
