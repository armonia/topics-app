/**
 * A card job that names a registry agent hands that agent to the card it makes.
 *
 * @covers SCHED-14
 */
import { describe, expect, test } from "bun:test";
import { createCardAction } from "./card-action";
import { createTaskService } from "../services/tasks";
import { freshDb, PID } from "../services/tasks-test-db";
import type { ScheduledJob } from "./store";

describe("SCHED-14: the card carries the registry agent to the dispatch", () => {
  const job = (agentId?: string) => ({
    id: "j1", name: "Weekly", projectId: PID,
    action: { kind: "card", text: "Weekly", status: "todo", labels: [], prompt: "Report", ...(agentId ? { agentId } : {}) },
  }) as unknown as ScheduledJob;

  test("a job with an agentId makes a card with that agent; one without makes an ordinary card", () => {
    const db = freshDb();
    const action = createCardAction(db, createTaskService(db));
    const now = new Date("2026-10-19T06:00:00.000Z");
    const withAgent = action.start(job("reporter"), {} as never, now) as { taskId: string };
    const plain = action.start(job(), {} as never, now) as { taskId: string };
    const agentOf = (id: string) => (db.query("SELECT agent_id FROM tasks WHERE id = ?").get(id) as { agent_id: string | null }).agent_id;
    expect(agentOf(withAgent.taskId)).toBe("reporter");
    expect(agentOf(plain.taskId)).toBeNull();
  });
});
