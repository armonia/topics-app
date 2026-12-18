/**
 * THE NODE MEASURE FOLLOWS THE REALIGN.  @covers KANBAN-15
 *
 * The pre-check realign moves the card branch (A to B); the node meter's
 * checkout is a separate detached one and must be told, or `checksCommit`
 * stays on A while `deliveryCommit` is B for good. This pins the wiring in
 * `runChecksGate`: the commit the realign produced reaches the checkout.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTasksRouter } from "./tasks";
import { freshDb, makeCtx, call } from "./tasks-test-support";

describe("a node delivery realigned before its checks", () => {
  let db: Database;
  const cwd = mkdtempSync(join(tmpdir(), "tasks-realign-wiring-"));
  beforeEach(() => { db = freshDb(); });
  afterAll(() => { rmSync(cwd, { recursive: true, force: true }); });

  test("the checkout is reattached on the commit the realign produced", async () => {
    const reattached: string[] = [];
    let head = "aaaaaaa1";
    let measure: ((taskId: string) => Promise<void>) | null = null;
    const router = createTasksRouter(makeCtx(db, []), undefined, {
      realignForChecks: async () => ({ ok: true, note: null, commit: "bbbbbbb2" }),
      nodeDeliveryCheckout: async () => ({
        cwd,
        head: async () => head,
        reattach: async (commit: string) => { reattached.push(commit); head = commit; return true; },
        release: async () => {},
      }),
      onAutoLand: (api: { measureNodeDelivery: (taskId: string) => Promise<void> }) => { measure = api.measureNodeDelivery; },
    } as unknown as Parameters<typeof createTasksRouter>[2]);
    const task = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "consegna nodo" }))!.json();
    await call(router, "PATCH", `/api/boards/${task.projectId}/settings`, { reviewChecks: [{ name: "bar", cmd: "exit 0" }] });
    db.run("UPDATE tasks SET status = 'review', delivery_branch = 'topics/node', delivery_commit = 'aaaaaaa1' WHERE id = ?", [task.id]);

    await measure!(task.id);

    expect(reattached).toEqual(["bbbbbbb2"]);
  });
});
