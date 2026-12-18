/**
 * THE BOARD PUBLISHES THE CARD'S BRANCH, OR REFUSES THE REVIEW SAYING WHY.  @covers KANBAN-142
 *
 * Route level: the move to review asks `taskPublishBranch`; a refusal is a 409
 * `review_branch_unpublished` with the reason and the card does not move.
 */
import { test, expect, describe, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTasksRouter } from "./tasks";
import { freshDb, makeCtx, call } from "./tasks-test-support";

describe("the publish gate on the move to review", () => {
  let db: Database; let broadcasts: any[];
  beforeEach(() => { db = freshDb(); broadcasts = []; });

  const mk = (answer: string | null | (() => Promise<string | null>), stepTimeoutMs?: number) =>
    createTasksRouter(makeCtx(db, broadcasts), undefined, {
      taskPublishBranch: typeof answer === "function" ? answer : async () => answer,
      ...(stepTimeoutMs ? { stepTimeoutMs } : {}),
    } as any);

  async function delivered(router: any) {
    const t = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "x" }))!.json();
    await call(router, "POST", `/api/sessions/s1/tasks/${t.id}/comments`, { content: "done" });
    return t;
  }

  test("an unpublishable branch: 409 review_branch_unpublished, the card stays", async () => {
    const r = mk("the branch `topics/x` is not on origin and the board could not publish it: push rifiutato");
    const t = await delivered(r);
    const resp = (await call(r, "PATCH", `/api/sessions/s1/tasks/${t.id}`, { status: "review", summary: "delivery summary" }))!;
    expect(resp.status).toBe(409);
    const err = await resp.json();
    expect(err.code).toBe("review_branch_unpublished");
    expect(err.error).toContain("could not publish");
    const got = await (await call(r, "GET", `/api/sessions/s1/tasks/${t.id}`))!.json();
    expect(got.task.status).not.toBe("review");
  });

  test("a published branch goes on to review", async () => {
    const r = mk(null);
    const t = await delivered(r);
    const resp = (await call(r, "PATCH", `/api/sessions/s1/tasks/${t.id}`, { status: "review", summary: "delivery summary" }))!;
    expect(resp.status).toBe(200);
  });

  async function refusedWith(r: any) {
    const t = await delivered(r);
    const resp = (await call(r, "PATCH", `/api/sessions/s1/tasks/${t.id}`, { status: "review", summary: "delivery summary" }))!;
    expect(resp.status).toBe(409);
    const err = await resp.json();
    const got = await (await call(r, "GET", `/api/sessions/s1/tasks/${t.id}`))!.json();
    expect(got.task.status).not.toBe("review");
    return err;
  }

  test("a push that outlives the step ceiling keeps the card out of review", async () => {
    const err = await refusedWith(mk(() => new Promise(() => {}), 20));
    expect(err.code).toBe("review_branch_unpublished");
    expect(err.error).toContain("took more than");
  });

  test("a push that throws keeps the card out of review, with the reason", async () => {
    const err = await refusedWith(mk(async () => { throw new Error("spawn failed"); }));
    expect(err.code).toBe("review_branch_unpublished");
    expect(err.error).toContain("spawn failed");
  });
});
