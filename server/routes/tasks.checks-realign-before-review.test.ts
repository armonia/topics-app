/**
 * THE NODE MEASURE BEFORE REVIEW FOLLOWS THE REALIGN TOO.  @covers KANBAN-15
 *
 * Same wiring as `tasks.checks-realign-wiring.test.ts`, on the path a delivery
 * takes while it is still with its agent: router, `runChecksGate`, the node
 * meter and `redCommentOf`, with only the checkout and the realign stubbed.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTasksRouter } from "./tasks";
import { freshDb, makeCtx, call } from "./tasks-test-support";

describe("a node delivery measured before review", () => {
  let db: Database;
  const cwd = mkdtempSync(join(tmpdir(), "tasks-realign-before-review-"));
  beforeEach(() => { db = freshDb(); });
  afterAll(() => { rmSync(cwd, { recursive: true, force: true }); });

  async function setup(cmd: string, realign: () => Promise<unknown> = async () => ({ ok: true, note: null, commit: "bbbbbbb2" })) {
    const reattached: string[] = [];
    let head = "aaaaaaa1";
    let measure: ((taskId: string) => Promise<string | null | undefined>) | null = null;
    const router = createTasksRouter(makeCtx(db, []), undefined, {
      realignForChecks: realign,
      nodeDeliveryCheckout: async () => ({
        cwd,
        head: async () => head,
        reattach: async (commit: string) => { reattached.push(commit); head = commit; return true; },
        release: async () => {},
      }),
      onAutoLand: (api: { measureNodeDeliveryBeforeReview: (taskId: string) => Promise<string | null | undefined> }) => { measure = api.measureNodeDeliveryBeforeReview; },
    } as unknown as Parameters<typeof createTasksRouter>[2]);
    const task = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "consegna nodo" }))!.json();
    await call(router, "PATCH", `/api/boards/${task.projectId}/settings`, { reviewChecks: [{ name: "bar", cmd }] });
    db.run("UPDATE tasks SET status = 'in_progress', delivery_branch = 'topics/node', delivery_commit = 'aaaaaaa1' WHERE id = ?", [task.id]);
    return { task, reattached, measure: measure! };
  }

  test("the checkout is moved onto the realigned commit before the bar runs", async () => {
    const { task, reattached, measure } = await setup("exit 0");
    expect(await measure(task.id)).toBeNull();
    expect(reattached).toEqual(["bbbbbbb2"]);
  });

  // The bar runs through /bin/sh, which a Windows host does not have: the check would end unknown, not red.
  test.skipIf(process.platform === "win32")("a red bar comes back as the comment the agent reads", async () => {
    const { task, measure } = await setup("exit 1");
    const red = await measure(task.id);
    expect(typeof red).toBe("string");
    expect(red).toContain("bar");
  });

  test("a red gate on a merge kept in the worktree says so, and does not ask to merge again", async () => {
    const { task, measure } = await setup("exit 0", async () => ({ ok: false, kept: true, reason: "gates:fast (exit 1): check:bloat" }));
    expect(typeof await measure(task.id)).toBe("string");
    const said = (db.query("SELECT content FROM task_comments WHERE task_id = ?").all(task.id) as { content: string }[]).map((c) => c.content).join("\n");
    expect(said).toContain("Main fuso nel ramo");
    expect(said).toContain("check:bloat");
    expect(said).not.toContain("git merge origin/main");
  });
});
