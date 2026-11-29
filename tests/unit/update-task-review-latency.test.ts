/**
 * `update_task` toward review used to hold the HTTP request for however long
 * the preview took to boot: install/build steps, a readiness wait, a
 * deep-link wait — measured at 18 minutes on one card, whose answer was "no
 * preview, memory under the floor". The gate itself is right (a `visibile`
 * card still needs a real preview to enter review) — only the WAIT for it is
 * the problem: one HTTP leg must never hold minutes of work.
 *
 * This asserts the preview boot now answers the SAME way the checks run
 * already does (`tasks.checks-gate.test.ts`, "gamba scaduta"): `pending` and
 * a short `legMs`, polled again, while the card stays put until there is a
 * real verdict.
 * @covers BOARD-POLICY-01
 */
import { test, expect, describe, beforeEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTasksRouter } from "../../server/routes/tasks";
import { freshDb, makeCtx, call } from "../../server/routes/tasks-test-support";

describe("update_task toward review does not block on the preview boot", () => {
  let db: Database; let broadcasts: any[];

  beforeEach(() => { db = freshDb(); broadcasts = []; });

  function label(taskId: string, value: string) {
    db.run("INSERT INTO task_labels (task_id, label, source, created_at) VALUES (?, ?, 'derived', ?)",
      [taskId, value, new Date().toISOString()]);
  }

  async function delivered(router: any) {
    const t = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "x" }))!.json();
    await call(router, "POST", `/api/sessions/s1/tasks/${t.id}/comments`, { content: "done, see demo/" });
    return t;
  }

  test("a slow preview boot answers 202/pending instead of holding the request, then lands once ready", async () => {
    let release: (() => void) | null = null;
    const previewReady = new Promise<void>((resolve) => { release = resolve; });
    let routerRef: any;
    const router = createTasksRouter(makeCtx(db, broadcasts), undefined, {
      taskCheckoutRef: async () => ({ cwd: "/wt/of/the/card", commit: "abc1234" }),
      taskWorktreeDirtProbe: async () => ({ ok: true, paths: [] }),
      // The real preview manager spends minutes here (install/build/ready/
      // deep-link waits); this stand-in waits on a promise the test controls
      // instead of real time.
      preparePreview: async (taskId: string) => {
        await previewReady;
        await call(routerRef, "PATCH", `/api/sessions/s1/tasks/${taskId}`, { previewImage: "/tmp/shot.png" });
      },
    } as any);
    routerRef = router;

    const t = await delivered(router);
    label(t.id, "visibile");

    const deliver = () => call(router, "PATCH", `/api/sessions/s1/tasks/${t.id}`,
      { status: "review", summary: "delivery summary", legMs: 30 });

    const pending = (await deliver())!;
    expect(pending.status).toBe(202);
    const body = await pending.json();
    expect(body.pending).toBe(true);
    expect(body.code).toBe("review_preview_running");

    const mid = await (await call(router, "GET", `/api/sessions/s1/tasks/${t.id}`))!.json();
    expect(mid.task.status).not.toBe("review"); // the card has not moved while the boot is still going

    release!();

    // Poll the same way `callUpdateTask` does: short legs until there is a
    // real verdict, well inside its 100-minute budget.
    let resp = (await deliver())!;
    for (let i = 0; i < 20 && resp.status === 202; i++) {
      await new Promise((r) => setTimeout(r, 5));
      resp = (await deliver())!;
    }
    expect(resp.status).toBe(200);

    const got = await (await call(router, "GET", `/api/sessions/s1/tasks/${t.id}`))!.json();
    expect(got.task.status).toBe("review");
    expect(got.task.previewImage).toBe("/tmp/shot.png");
  });

  test("a preview that never arrives still answers the ordinary refusal, not a hang", async () => {
    const router = createTasksRouter(makeCtx(db, broadcasts), undefined, {
      taskCheckoutRef: async () => ({ cwd: "/wt/of/the/card", commit: "abc1234" }),
      taskWorktreeDirtProbe: async () => ({ ok: true, paths: [] }),
      preparePreview: async () => { /* never writes a preview — a project with no boot command */ },
    } as any);

    const t = await delivered(router);
    label(t.id, "visibile");

    const resp = (await call(router, "PATCH", `/api/sessions/s1/tasks/${t.id}`,
      { status: "review", summary: "delivery summary", legMs: 30 }))!;
    expect(resp.status).toBe(409);
    const err = await resp.json();
    expect(err.code).toBe("review_needs_preview");

    const got = await (await call(router, "GET", `/api/sessions/s1/tasks/${t.id}`))!.json();
    expect(got.task.status).not.toBe("review");
  });
});
