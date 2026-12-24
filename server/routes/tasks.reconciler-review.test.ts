/**
 * A technical delivery reaches done with no chat and no person, on a board whose
 * card reconciler is on: the one reviewer, its verdict, the automatic land.
 * Router, reconciler pass and reviewer are the real ones; git, the test runner,
 * the model and the merge are doors.
 * @covers KANBAN-RECON-03, KANBAN-RECON-05
 */
import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { createTasksRouter } from "./tasks";
import { call, makeCtx } from "./tasks-test-support";
import { runMigrations } from "../db";
import { createTaskService } from "../services/tasks";
import { createLedger } from "../services/reconciler/ledger";
import { createReconcilerPass } from "../services/reconciler/pass";
import { createTopicsFacts } from "../services/reconciler-topics-facts";
import { createTopicsEffects } from "../services/reconciler-topics-effects";
import { createTopicsReview } from "../services/reconciler-topics-review";
import type { Checkout } from "../services/reconciler-topics-reviewer";

const MERGED = {
  status: "merged", commit: "a5f83e0e", branch: "topics/auto", repoPath: "/repo",
  touchedClient: false, touchedServer: true, touchedNative: false,
  landedNotLive: false, checkoutBranch: "main", deliveryDrift: null, realigned: null,
};
const COMMIT = "abc1234";

describe("a delivery reviewed by the reconciler", () => {
  const cwd = mkdtempSync(join(tmpdir(), "reconciler-review-"));
  afterAll(() => rmSync(cwd, { recursive: true, force: true }));

  function repoAhead(): string {
    const repo = join(cwd, "ahead");
    const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, env: gitEnv() });
    if (!Bun.spawnSync(["git", "init", "-q", "-b", "topics/auto", repo], { env: gitEnv() }).success) throw new Error("git init failed");
    git("commit", "-q", "--allow-empty", "-m", "a commit nobody reviewed");
    return repo;
  }

  async function deliver(k: { files?: string[]; intent?: "no"; bar?: string; checksCommit?: string; verdict?: "ok" | "reject"; headMoves?: boolean } = {}) {
    const db = new Database(":memory:");
    db.run("PRAGMA foreign_keys = OFF");
    runMigrations(db, join(import.meta.dir, "../.."));
    const svc = createTaskService(db);
    const merges: string[] = [];
    const reviewed: string[] = [];
    // A real repository whose delivery branch is past the reviewed commit: what the land reads as its head.
    let moved: string | null = null;
    let api: { reviewBounce(p: string, t: string, why: string): boolean; tryAutoLand(p: string, t: string): Promise<unknown>; sweepAutoLand(): Promise<number> } | null = null;
    const router = createTasksRouter(makeCtx(db, []), undefined, {
      taskCheckoutRef: async () => ({ cwd, commit: k.checksCommit ?? COMMIT }),
      realignForChecks: async () => ({ ok: true, note: null }),
      taskDeliveryRef: async () => ({ branch: "topics/auto", commit: COMMIT, repoPath: "/repo" }),
      integrationRepo: async () => moved,
      ownCommitFiles: async () => [{ path: "server/lib/git-numstat.ts", added: true }],
      deliveryFiles: async () => k.files ?? ["server/sum.ts"],
      deliveryReferenced: async () => [],
      autoLandPollMs: 5,
      onAutoLand: (a: typeof api) => { api = a; },
      autoMerge: {
        tryMerge: async (taskId: string, _t: string, delivery: { beforeMerge?: (sha: string) => Promise<string | null>; commit: string | null }) => {
          const stop = await delivery.beforeMerge?.(delivery.commit ?? "");
          if (stop) return { status: "skipped", code: "auto-land-stopped", reason: stop };
          merges.push(taskId);
          return MERGED;
        },
        buildClient: async () => ({ code: 0, stderr: "" }),
      } as never,
      confirmLandedOnMain: async () => true,
      stampLanding: async (taskId: string, verdict: string) => {
        if (verdict !== "ask") svc.recordLandingState({ taskId, state: verdict as never, checkedAt: new Date().toISOString(), witnessed: true });
      },
    } as never);

    let n = 0;
    const answers = k.verdict === "reject"
      ? [{ action: "verdict", verdict: "reject", why: "the empty list still crashes", object: "server/sum.ts" }]
      : [{ action: "probe", dir: "server", content: "x" }, { action: "verdict", verdict: "ok", probe: 1, case: "the empty list" }];
    const checkout: Checkout = { test: async (_f, at) => (at === "base" ? { exit: 1, output: "" } : { exit: 0, output: " 1 pass" }), read: () => "", write: () => {}, dispose: async () => {} };
    const reviews = createTopicsReview({
      db, svc,
      repoOf: async () => "/repo",
      run: async () => ({ code: 1, out: "", err: "" }),
      isActive: () => true,
      machineBlock: () => null,
      bounce: (p, t, why) => api!.reviewBounce(p, t, why),
      tryLand: (p, t) => api!.tryAutoLand(p, t),
      changed: () => {},
      doors: (_task, commit) => {
        reviewed.push(commit);
        let i = 0;
        return {
          files: async () => k.files ?? ["server/sum.ts"], diff: async () => "diff", screens: async () => ({ kind: "none" }),
          checkout: async () => checkout, nonce: () => `n${++n}`,
          // The branch moves while the reviewer reads it.
          ask: async () => { if (k.headMoves) moved = repoAhead(); return JSON.stringify({ nonce: `n${n}`, ...answers[i++] }); },
        };
      },
    });

    const task = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "sum of an empty list" }))!.json() as { id: string; projectId: string };
    db.prepare("UPDATE tasks SET status = 'in_progress', auto_merge_intent = ? WHERE id = ?").run(k.intent ?? "board", task.id);
    svc.updateBoardSettings(task.projectId, { dispatchAutoMerge: true, reviewChecks: [{ name: "ok", cmd: k.bar ?? "true" }] });
    createLedger(db).setMode(task.projectId, "on", Date.now());
    await call(router, "POST", `/api/sessions/s1/tasks/${task.id}/comments`, { content: "done" });
    await call(router, "PATCH", `/api/sessions/s1/tasks/${task.id}`, { status: "review", summary: "fixed", legMs: 10_000 });
    await Bun.sleep(80);

    const facts = createTopicsFacts({
      svc, reviews, reviewRequired: () => true, turnAlive: () => false, machineBlock: () => null, quotaSpentUntil: () => null,
      landPending: () => false, repoOf: async () => "/repo", branchExists: async () => true, onMain: async () => false,
      outsideMain: async () => null, run: async () => ({ code: 1, out: "", err: "no such remote" }),
    });
    const effects = createTopicsEffects({
      svc, recover: async () => {}, relaunchLand: async () => {}, outsideMain: async () => null, changed: () => {},
      requestReview: (id, commit) => reviews.request(id, commit),
      bounceRejected: () => {},
    });
    const pass = createReconcilerPass({ ledger: createLedger(db), facts, effects, isActive: () => true });
    const round = async () => { await pass(); await reviews.idle(); await Bun.sleep(80); };
    await round();
    return { id: task.id, merges, reviewed, round, sweep: async () => { await api!.sweepAutoLand(); await Bun.sleep(80); }, read: () => svc.get(task.id)!, reviews };
  }

  test("reaches done with no chat and no person, with the proof on the thread", async () => {
    const d = await deliver();
    expect(d.reviewed).toEqual([COMMIT]);
    expect(d.merges).toEqual([d.id]);
    expect(d.read().task.status).toBe("done");
    expect(d.read().comments.some((c) => c.content.includes("zz-review-probe-1.test.ts` -> exit 0"))).toBe(true);
  }, 60_000);

  test("is not merged with a red bar", async () => {
    const d = await deliver({ bar: "false" });
    await d.sweep();
    expect(d.merges).toEqual([]);
    expect(d.read().task.status).not.toBe("done");
  }, 60_000);

  test("is not merged when the head moved after the verdict", async () => {
    const d = await deliver({ headMoves: true });
    await d.sweep();
    expect(d.merges).toEqual([]);
    expect(d.read().task.status).not.toBe("done");
  }, 60_000);

  test("marked no: reviewed, never merged", async () => {
    const d = await deliver({ intent: "no" });
    await d.sweep();
    expect(d.reviewed).toEqual([COMMIT]);
    expect(d.merges).toEqual([]);
    expect(d.read().task.status).toBe("review");
  }, 60_000);

  test("of a reserved class waits for a person", async () => {
    const d = await deliver({ files: ["server/billing.ts"] });
    await d.round();
    await d.sweep();
    expect(d.merges).toEqual([]);
    expect(d.read().task.status).toBe("review");
    expect(d.read().comments.some((c) => c.content.includes("security or money"))).toBe(true);
  }, 60_000);

  test("rejected goes back to its author with the finding", async () => {
    const d = await deliver({ verdict: "reject" });
    expect(d.read().task.status).not.toBe("review");
    expect(d.read().comments.some((c) => c.content.includes("the empty list still crashes"))).toBe(true);
    expect(d.merges).toEqual([]);
  }, 60_000);
});
