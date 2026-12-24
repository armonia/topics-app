/**
 * Sessions, usage and node runs of a card, Bun against Rust.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, test } from "bun:test";
import { bench, card, comment, insert } from "./query-bench";

function seed(db: import("bun:sqlite").Database) {
  for (const id of ["old", "new", "other"]) insert(db, "topics", { id, name: id });
  card(db, "parent", { status: "in_progress", assigned_topic_id: "old", dispatch_attempts: 3 });
  card(db, "kid-done", { status: "done", parent_task_id: "parent", created_by_topic_id: "old" });
  card(db, "kid-held", { status: "done", parent_task_id: "parent", created_by_topic_id: "old" });
  card(db, "waiter", { blocked_by_task_id: "kid-held" });
  card(db, "kid-review", { status: "review", parent_task_id: "parent", created_by_topic_id: "old", dispatch_attempts: 2, dispatch_state: "needs_input" });
  card(db, "kid-todo", { status: "todo", parent_task_id: "parent", created_by_topic_id: "old", kanban_order: 1 });
  card(db, "kid-other", { status: "todo", parent_task_id: "parent", created_by_topic_id: "other" });
  insert(db, "approvals", { id: "ap", task_id: "kid-review", requested_by: "x", approval_type: "review", created_at: "x" });
  insert(db, "machines", { id: "m" });
  card(db, "run", { status: "done", node_run_id: "r0", machine_id: "m", model: "opus", model_effort: "high" });
  insert(db, "agent_spend", { task_id: "run", at: "2026-07-09T00:00:00.000Z", cents: 1, unpriced_cost_tokens: 5 });
  comment(db, "parent", "before");
}

let b: Awaited<ReturnType<typeof bench>>;
beforeAll(async () => { b = await bench(seed); });
afterAll(() => b?.stop());

describe("bindTopic", () => {
  for (const args of [
    { taskId: "parent", topicId: "new", freshSession: true, ownChat: true },
    { taskId: "parent", topicId: "old", freshSession: true },
    { taskId: "parent", topicId: "new" },
    { taskId: "nope", topicId: "new" },
  ]) {
    test(JSON.stringify(args), async () => {
      const s = b.open();
      await s.same("worktree.bindTopic", args, (v) => v.bindTopic(args));
      s.sameRows();
      s.close();
    });
  }
});

describe("usage, node runs and model", () => {
  test("usage counters and spend", async () => {
    const s = b.open();
    const rec = (a: { taskId: string; addMs: number; addTokens: number; addCacheReadTokens?: number }) => s.same("worktree.recordAgentUsage", a, (v) => v.recordAgentUsage(a));
    await rec({ taskId: "run", addMs: 10.9, addTokens: -3, addCacheReadTokens: 7 });
    await rec({ taskId: "nope", addMs: 1, addTokens: 1 });
    const raise = (a: { taskId: string; tokens: number; cacheReadTokens: number; costCents?: number; unpricedCostTokens?: number }) =>
      s.same("worktree.raiseAgentUsage", a, (v) => v.raiseAgentUsage(a));
    await raise({ taskId: "run", tokens: 100, cacheReadTokens: 2 });
    await raise({ taskId: "run", tokens: 50, cacheReadTokens: 1, costCents: 40, unpricedCostTokens: 9 });
    await raise({ taskId: "run", tokens: 200, cacheReadTokens: 1, costCents: 30, unpricedCostTokens: 9 });
    await raise({ taskId: "nope", tokens: 1, cacheReadTokens: 1 });
    s.sameRows();
    s.close();
  });

  test("node runs", async () => {
    const s = b.open();
    const all = async () => {
      for (const id of ["run", "nope"]) {
        await s.same("worktree.nodeRunOf", { taskId: id }, (v) => v.nodeRunOf(id));
        await s.same("worktree.nodeRunBriefedAt", { taskId: id }, (v) => v.nodeRunBriefedAt(id));
        await s.same("worktree.nodeRunIsOpen", { taskId: id }, (v) => v.nodeRunIsOpen(id));
      }
      await s.same("worktree.retiredNodeRuns", {}, (v) => v.retiredNodeRuns!());
    };
    await all();
    await s.same("worktree.setNodeRun", { taskId: "run", runId: "r1", briefedAt: "b" }, (v) => v.setNodeRun("run", "r1", "b"));
    await all();
    await s.same("worktree.closeNodeRun", { taskId: "run" }, (v) => v.closeNodeRun("run"));
    s.sameRows();
    await s.same("worktree.setNodeRun", { taskId: "run", runId: null, briefedAt: "b" }, (v) => v.setNodeRun("run", null, "b"));
    s.sameRows();
    s.close();
  });

  for (const args of [
    { taskId: "run", model: "opus" },
    { taskId: "run", model: "sonnet" },
    { taskId: "run", model: "" },
    { taskId: "run", model: "sonnet", effort: "max" },
    { taskId: "run", model: "sonnet", effort: null },
    { taskId: "run", model: "sonnet", effort: "auto" },
    { taskId: "run", model: "sonnet", effort: "huge" },
    { taskId: "nope", model: null },
  ] as Array<{ taskId: string; model: string | null; effort?: string | null }>) {
    test(`setModel ${JSON.stringify(args)}`, async () => {
      const s = b.open();
      await s.same("worktree.setModel", args, (v) => v.setModel(args));
      s.sameRows();
      s.close();
    });
  }
});
