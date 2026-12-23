/**
 * A DELIVERY WITHOUT `Req:`/`Change:` IS REFUSED AT THE MOVE TO REVIEW.  @covers KANBAN-WORK-REF-01
 *
 * Route level: the move to review asks `taskWorkRef`; a refusal is a 409
 * `review_needs_work_ref` with the reason and the card does not move.
 */
import { test, expect, describe, beforeEach, spyOn } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTasksRouter } from "./tasks";
import { freshDb, makeCtx, call } from "./tasks-test-support";
import { workRefReason } from "../services/work-ref-gate";

describe("the work-ref gate on the move to review", () => {
  let db: Database; let broadcasts: any[];
  beforeEach(() => { db = freshDb(); broadcasts = []; });

  const mk = (answer: () => Promise<string | null>, stepTimeoutMs?: number) =>
    createTasksRouter(makeCtx(db, broadcasts), undefined, {
      taskWorkRef: answer,
      ...(stepTimeoutMs ? { stepTimeoutMs } : {}),
    } as any);

  async function deliver(router: any) {
    const t = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "x" }))!.json();
    await call(router, "POST", `/api/sessions/s1/tasks/${t.id}/comments`, { content: "done" });
    const resp = (await call(router, "PATCH", `/api/sessions/s1/tasks/${t.id}`, { status: "review", summary: "delivery summary" }))!;
    const got = await (await call(router, "GET", `/api/sessions/s1/tasks/${t.id}`))!.json();
    return { resp, status: got.task.status };
  }

  test("a branch without a trailer: 409 review_needs_work_ref naming Req: and Change:, the card stays", async () => {
    const reason = workRefReason("✗ check-work-ref: il lavoro non dice quale requisito cambia (D24)");
    const { resp, status } = await deliver(mk(async () => reason));
    expect(resp.status).toBe(409);
    const err = await resp.json();
    expect(err.code).toBe("review_needs_work_ref");
    expect(err.error).toContain("Req:");
    expect(err.error).toContain("Change:");
    expect(status).not.toBe("review");
  });

  test("a branch whose trailer resolves goes on to review", async () => {
    const { resp, status } = await deliver(mk(async () => null));
    expect(resp.status).toBe(200);
    expect(status).toBe("review");
  });

  test("a check that throws or hangs never blocks the delivery", async () => {
    expect((await deliver(mk(async () => { throw new Error("spawn failed"); }))).resp.status).toBe(200);
    db = freshDb();
    expect((await deliver(mk(() => new Promise(() => {}), 20))).resp.status).toBe(200);
  });

  test("a check that throws or hangs leaves a warning", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await deliver(mk(async () => { throw new Error("spawn failed"); }));
      expect(warn.mock.calls.some((c) => String(c[0]).includes("work-ref check failed"))).toBe(true);
      warn.mockClear();
      db = freshDb();
      await deliver(mk(() => new Promise(() => {}), 20));
      expect(warn.mock.calls.some((c) => String(c[0]).includes("exceeded the ceiling"))).toBe(true);
    } finally { warn.mockRestore(); }
  });
});
