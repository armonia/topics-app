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
import { createTasksChecksDelivery } from "../../server/routes/tasks-checks-delivery";
import { freshDb, makeCtx, call } from "../../server/routes/tasks-test-support";

describe("update_task toward review does not block on the preview boot", () => {
  let db: Database; let broadcasts: any[];

  beforeEach(() => { db = freshDb(); broadcasts = []; });

  function label(taskId: string, value: string) {
    db.run("INSERT INTO task_labels (task_id, label, source, created_at) VALUES (?, ?, 'derived', ?)",
      [taskId, value, new Date().toISOString()]);
  }

  async function delivered(router: any, text = "x") {
    const t = await (await call(router, "POST", "/api/sessions/s1/tasks", { text }))!.json();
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

  test("if the client stops polling after the first 202, the card still lands in review by itself", async () => {
    let release: (() => void) | null = null;
    const previewReady = new Promise<void>((resolve) => { release = resolve; });
    let routerRef: any;
    const router = createTasksRouter(makeCtx(db, broadcasts), undefined, {
      taskCheckoutRef: async () => ({ cwd: "/wt/of/the/card", commit: "abc1234" }),
      taskWorktreeDirtProbe: async () => ({ ok: true, paths: [] }),
      preparePreview: async (taskId: string) => {
        await previewReady;
        await call(routerRef, "PATCH", `/api/sessions/s1/tasks/${taskId}`, { previewImage: "/tmp/shot2.png" });
      },
    } as any);
    routerRef = router;

    const t = await delivered(router);
    label(t.id, "visibile");

    const pending = (await call(router, "PATCH", `/api/sessions/s1/tasks/${t.id}`,
      { status: "review", summary: "delivery summary", legMs: 30 }))!;
    expect(pending.status).toBe(202);

    // The client never calls again: no more PATCH from here on. Only the boot
    // finishing, which must re-issue the remembered PATCH itself.
    release!();
    await new Promise((r) => setTimeout(r, 400));

    const got = await (await call(router, "GET", `/api/sessions/s1/tasks/${t.id}`))!.json();
    expect(got.task.status).toBe("review");
    expect(got.task.previewImage).toBe("/tmp/shot2.png");
  });

  test("a 409 after a pending preview leg forgets the remembered delivery, so a boot does not retry it", async () => {
    let release: (() => void) | null = null;
    const previewDone = new Promise<void>((resolve) => { release = resolve; });
    const router = createTasksRouter(makeCtx(db, broadcasts), undefined, {
      taskCheckoutRef: async () => ({ cwd: "/wt/of/the/card", commit: "abc1234" }),
      taskWorktreeDirtProbe: async () => ({ ok: true, paths: [] }),
      preparePreview: async () => { await previewDone; /* never writes a preview */ },
    } as any);

    const t = await delivered(router);
    label(t.id, "visibile");

    const deliver = () => call(router, "PATCH", `/api/sessions/s1/tasks/${t.id}`,
      { status: "review", summary: "delivery summary", legMs: 30 });

    const pending = (await deliver())!;
    expect(pending.status).toBe(202);
    expect(db.query("SELECT task_id FROM pending_deliveries WHERE task_id = ?").all(t.id).length).toBe(1);

    release!();
    let resp = (await deliver())!;
    for (let i = 0; i < 20 && resp.status === 202; i++) {
      await new Promise((r) => setTimeout(r, 5));
      resp = (await deliver())!;
    }
    expect(resp.status).toBe(409);
    expect(db.query("SELECT task_id FROM pending_deliveries WHERE task_id = ?").all(t.id).length).toBe(0);
  });

  test("two cards' preview boots run at once, not queued behind each other", async () => {
    const started: string[] = [];
    const releases: Record<string, () => void> = {};
    const router = createTasksRouter(makeCtx(db, broadcasts), undefined, {
      taskCheckoutRef: async () => ({ cwd: "/wt/of/the/card", commit: "abc1234" }),
      taskWorktreeDirtProbe: async () => ({ ok: true, paths: [] }),
      preparePreview: async (taskId: string) => {
        started.push(taskId);
        await new Promise<void>((resolve) => { releases[taskId] = resolve; });
      },
    } as any);

    const a = await delivered(router, "card a");
    label(a.id, "visibile");
    const b = await delivered(router, "card b");
    label(b.id, "visibile");

    const deliver = (id: string) => call(router, "PATCH", `/api/sessions/s1/tasks/${id}`,
      { status: "review", summary: "delivery summary", legMs: 30 });

    const [respA, respB] = await Promise.all([deliver(a.id), deliver(b.id)]);
    expect(respA!.status).toBe(202);
    expect(respB!.status).toBe(202);
    // Both booted — a single-lane gate would have left `b` queued, never
    // calling `preparePreview` for it until `a`'s boot ended.
    expect(started.sort()).toEqual([a.id, b.id].sort());

    releases[a.id]?.();
    releases[b.id]?.();
  });
});

describe("settleDelivery waits for every gate `registerDeliveryGate` added, not only the checks one", () => {
  // The leg that boots a preview (tasks-guards.ts) registers itself as a gate
  // `settleDelivery` must also wait on: a round resumed from a BOOT (not from
  // the leg's own "I just finished" callback) only knows about `checksGate` on
  // its own, and would reissue the remembered PATCH mid-boot otherwise.
  test("no reissue while a registered gate still reports running; reissues once it stops", async () => {
    const db = freshDb();
    const calls: string[] = [];
    const core = {
      ctx: { db }, opts: undefined, dispatcher: undefined, svc: {},
      attempts: undefined, db, json: undefined, readJSON: undefined, matchRoute: undefined,
      broadcastToAll: () => {}, broadcastToTopicSubscribers: () => {},
      getTopicBySessionKey: () => null, isPathAllowed: () => true,
    } as any;
    const late = {} as any;
    late.tasksRouter = async (req: Request) => { calls.push(req.url); return new Response(null, { status: 200 }); };
    const checksDelivery = createTasksChecksDelivery(core, late);

    const taskId = "t1";
    checksDelivery.rememberDelivery(taskId, `/api/sessions/s1/tasks/${taskId}`, { status: "review" });
    let running = true;
    checksDelivery.registerDeliveryGate(() => running);

    checksDelivery.settleDelivery(taskId);
    await new Promise((r) => setTimeout(r, 100));
    expect(calls).toEqual([]); // the gate still says "running": no reissue yet

    running = false;
    await new Promise((r) => setTimeout(r, 300)); // the next retry tick (every 250ms)
    expect(calls.length).toBe(1);
  });
});
