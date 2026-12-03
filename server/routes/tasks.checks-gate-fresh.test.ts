/**
 * The red-checks gate reads the PR as it is NOW, not the verdict stored on the card.
 * A stored red with a PR that went green lets the land through; a PR that is red
 * today answers 409 naming the check that is red today.  @covers LAND-05
 */
import { test, expect, describe } from "bun:test";
import { createTasksRouter } from "./tasks";
import { judgeRollup, readPrChecksNow } from "../services/pr-checks-reread";
import { freshDb, makeCtx, call } from "./tasks-test-support";

function setup(now: Awaited<ReturnType<typeof readPrChecksNow>>) {
  const db = freshDb();
  const autoMerge = { tryMerge: async () => ({ status: "nothing" }), buildClient: async () => ({ code: 0, stderr: "" }) } as any;
  const dispatcher = { onEnterTodo() {}, onLeaveTodo() {}, onBlockerDone() {}, resume: async () => {} } as any;
  const router = createTasksRouter(makeCtx(db, []), dispatcher, {
    autoMerge, integrationRepo: async () => "/repo", readPrChecksNow: async () => now,
  } as any);
  return { db, router };
}

async function redCard(db: any, router: any): Promise<string> {
  db.run("INSERT INTO topics (id) VALUES ('top-1')");
  const t = await (await call(router, "POST", "/api/boards/pX/tasks", { text: "feature" }))!.json();
  db.prepare("UPDATE tasks SET assigned_topic_id = 'top-1', status = 'review', delivery_branch = 'topics/x', checks_state = 'fail', checks_json = ? WHERE id = ?")
    .run(JSON.stringify([{ name: "e2e-ci", cmd: "ci", ok: false, code: 1, ms: 1, timedOut: false, tail: "old" }]), t.id);
  db.prepare("INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES ('c1', ?, 'claude', 'consegna', 'comment', ?)")
    .run(t.id, new Date().toISOString());
  return t.id;
}

describe("checks gate: fresh PR read", () => {
  test("stored red, PR green now: the land goes through and the card carries the green verdict", async () => {
    const { db, router } = setup({ kind: "green", head: "abc1234" });
    const id = await redCard(db, router);
    const res = (await call(router, "POST", `/api/boards/pX/tasks/${id}/land`, {}))!;
    expect(res.status).toBe(202);
    const row = db.query("SELECT checks_state, checks_commit FROM tasks WHERE id = ?").get(id) as any;
    expect(row.checks_state).toBe("pass");
    expect(row.checks_commit).toBe("abc1234");
  });

  test("stored red, PR red now: 409 naming the check that is red now", async () => {
    const { db, router } = setup({ kind: "red", head: "abc1234", name: "unit-shard-2" });
    const id = await redCard(db, router);
    const res = (await call(router, "POST", `/api/boards/pX/tasks/${id}/land`, {}))!;
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("unit-shard-2");
  });

  test("PR unreadable: the stored verdict still refuses", async () => {
    const { db, router } = setup({ kind: "unknown" });
    const id = await redCard(db, router);
    const res = (await call(router, "POST", `/api/boards/pX/tasks/${id}/land`, {}))!;
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("e2e-ci");
  });

  test("approve with the PR green now goes through", async () => {
    const { db, router } = setup({ kind: "green", head: "abc1234" });
    const id = await redCard(db, router);
    const res = (await call(router, "POST", `/api/boards/pX/tasks/${id}/review`, { decision: "approve" }))!;
    // The fixture has no real branch, so a later gate may still refuse; the red-checks gate must not.
    expect(await res.text()).not.toContain("e2e-ci");
    const row = db.query("SELECT checks_state FROM tasks WHERE id = ?").get(id) as any;
    expect(row.checks_state).toBe("pass");
  });

  test("approve reads the PR too", async () => {
    const { db, router } = setup({ kind: "red", head: null, name: "lint" });
    const id = await redCard(db, router);
    const res = (await call(router, "POST", `/api/boards/pX/tasks/${id}/review`, { decision: "approve" }))!;
    expect(res.status).toBe(409);
  });
});

describe("judgeRollup", () => {
  test("verdicts", () => {
    expect(judgeRollup([{ name: "a", status: "COMPLETED", conclusion: "SUCCESS" }, { name: "b", status: "COMPLETED", conclusion: "SKIPPED" }]).kind).toBe("green");
    expect(judgeRollup([{ name: "a", status: "COMPLETED", conclusion: "SUCCESS" }, { name: "b", status: "COMPLETED", conclusion: "FAILURE" }])).toEqual({ kind: "red", name: "b" });
    expect(judgeRollup([{ name: "a", status: "IN_PROGRESS", conclusion: "" }]).kind).toBe("unknown");
    expect(judgeRollup([]).kind).toBe("unknown");
  });
  test("readPrChecksNow: a failed gh is unknown", async () => {
    expect(await readPrChecksNow("/x", "b", async () => ({ code: 1, out: "" }))).toEqual({ kind: "unknown" });
    const out = JSON.stringify({ headRefOid: "h", statusCheckRollup: [{ context: "ci", state: "SUCCESS" }] });
    expect(await readPrChecksNow("/x", "b", async () => ({ code: 0, out }))).toEqual({ kind: "green", head: "h" });
  });
});
