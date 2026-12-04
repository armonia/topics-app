/**
 * THE CEILING ON AUTOMATIC CARDS (board POST): a repeat of an open card becomes
 * a quiet comment, a card that blocks nothing is refused, a person's card is
 * never touched.
 * @covers KANBAN-05
 */
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { createTasksRouter } from "./tasks";
import { mainCiCauseKey } from "../services/card-dedupe";
import { freshDb, makeCtx, call } from "./tasks-test-support";

const PATH = "/api/boards/pg/tasks";
const AUTO = { "X-Topics-Agent": "tester" };

describe("automation card gate", () => {
  let db: Database; let router: ReturnType<typeof createTasksRouter>;
  const post = (body: Record<string, unknown>, headers: HeadersInit = AUTO) => call(router, "POST", PATH, body, headers) as Promise<Response>;
  beforeEach(() => { delete process.env.TOPICS_AUTOMATION_GATE; db = freshDb(); router = createTasksRouter(makeCtx(db, [])); });
  afterEach(() => { delete process.env.TOPICS_AUTOMATION_GATE; });

  test("by default a card without a reason is refused with what to send", async () => {
    const r = await post({ text: "Fix the flaky thing" });
    expect(r.status).toBe(409);
    const body = await r.json();
    expect(body.code).toBe("no_reason");
    expect(body.error).toContain("blocks");
    expect(body.error).toContain("kind");
  });

  test("warn mode: a card without a reason is born with a warning note, not refused", async () => {
    process.env.TOPICS_AUTOMATION_GATE = "warn";
    const r = await post({ text: "Fix the flaky thing" });
    expect(r.status).toBe(201);
    const card = await r.json();
    const note = db.query("SELECT content FROM task_comments WHERE task_id = ? AND content LIKE 'Born without a declared reason%'").get(card.id);
    expect(note).toBeTruthy();
  });

  test("a product defect is accepted", async () => {
    const r = await post({ text: "Push notifications broken", kind: "product" });
    expect(r.status).toBe(201);
  });

  test("a card that blocks another card is accepted and notes it there", async () => {
    const target = await (await post({ text: "Target card", kind: "product" })).json();
    const r = await post({ text: "Unblock the target", blocks: target.id });
    expect(r.status).toBe(201);
    const note = db.query("SELECT content FROM task_comments WHERE task_id = ? AND content LIKE '%blocks this one%'").get(target.id);
    expect(note).toBeTruthy();
  });

  test("a card that blocks a card not on the board is refused", async () => {
    const r = await post({ text: "Unblock ghost", blocks: "nope" });
    expect(r.status).toBe(409);
    expect((await r.json()).code).toBe("unknown_blocks");
  });

  test("a person's request as source is accepted", async () => {
    const r = await post({ text: "From a message", source: "message:abc123" });
    expect(r.status).toBe(201);
  });

  test("a re-worded title of the same cause becomes a comment too", async () => {
    const first = await (await post({ text: "Main CI is red: the unit suite fails on the shard step", kind: "product" })).json();
    const r = await post({ text: "Main CI red: unit suite fails on the shard step again", kind: "product" });
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body.merged).toBe(true);
    expect(body.id).toBe(first.id);
  });

  test("same normalized title becomes a comment on the open card", async () => {
    const first = await (await post({ text: "CI is red on main", kind: "product" })).json();
    const r = await post({ text: "  ci is RED on main ", description: "second sighting", kind: "product" });
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body.merged).toBe(true);
    expect(body.id).toBe(first.id);
    const note = db.query("SELECT quiet, content FROM task_comments WHERE task_id = ? AND content LIKE '%second sighting%'").get(first.id) as { quiet: number } | null;
    expect(note?.quiet).toBe(1);
    expect((db.query("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n).toBe(1);
  });

  test("same declared key merges even with a different title", async () => {
    const first = await (await post({ text: "Red A", kind: "product", fingerprint: "cause-1" })).json();
    const r = await post({ text: "Red B", kind: "product", fingerprint: "cause-1" });
    expect(r.status).toBe(200);
    expect((await r.json()).id).toBe(first.id);
  });

  test("a CI report without a key folds by the derived main-ci cause, a non-CI title does not", async () => {
    const first = await (await post({ text: "Main CI is red: unit shard 3 fails", kind: "product" })).json();
    const second = await post({ text: "Gates rotti su main: bundle check fallito", kind: "product" });
    expect(second.status).toBe(200);
    const secondBody = await second.json();
    expect(secondBody.merged).toBe(true);
    expect(secondBody.id).toBe(first.id);
    const third = await post({ text: "e2e failing on main after the last merge", kind: "product" });
    expect(third.status).toBe(200);
    expect((await third.json()).merged).toBe(true);
    const other = await post({ text: "Settings page shows the wrong avatar", kind: "product" });
    expect(other.status).toBe(201);
    expect((await other.json()).merged).toBeUndefined();
    const stored = db.query("SELECT fingerprint FROM tasks WHERE id = ?").get(first.id) as { fingerprint: string | null };
    expect(stored.fingerprint).toBe("main-ci:pg");
  });

  test("mainCiCauseKey needs main, a CI stage and a failure", () => {
    expect(mainCiCauseKey("Main CI is red", "p1")).toBe("main-ci:p1");
    expect(mainCiCauseKey("CI red on a feature branch", "p1")).toBeNull();
    expect(mainCiCauseKey("Main page redesign", "p1")).toBeNull();
  });

  test("a closed card is history: the same title opens a new one", async () => {
    const first = await (await post({ text: "Once again", kind: "product" })).json();
    db.run("UPDATE tasks SET status = 'done' WHERE id = ?", [first.id]);
    expect((await post({ text: "Once again", kind: "product" })).status).toBe(201);
  });

  test("a card from the interface is never touched", async () => {
    expect((await post({ text: "Mine" }, { "X-Topics-Action-Origin": "interface" })).status).toBe(201);
    expect((await post({ text: "Mine" }, { "X-Topics-Action-Origin": "interface" })).status).toBe(201);
  });

  test("a monitored cron cause is exempt from the reason and merges its recurrence", async () => {
    const h = { "X-Topics-Agent": "x" };
    const a = await post({ text: "Disk full", createdBy: "cron:machine-security", fingerprint: "disk:m1" }, h);
    expect(a.status).toBe(201);
    const b = await post({ text: "Disk full again", createdBy: "cron:machine-security", fingerprint: "disk:m1" }, h);
    expect(b.status).toBe(200);
    expect((await b.json()).merged).toBe(true);
  });

  test("the reminder sync is covered: one card per reminder key, a repeat is a comment", async () => {
    const sync = { "X-Topics-Agent": "sync" };
    const first = await (await post({ text: "Call the supplier", source: "task-sync", fingerprint: "reminder:529592" }, sync)).json();
    const again = await post({ text: "Call the supplier (copy)", source: "task-sync", fingerprint: "reminder:529592" }, sync);
    expect(again.status).toBe(200);
    const body = await again.json();
    expect(body.merged).toBe(true);
    expect(body.id).toBe(first.id);
  });
});
