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
import { createCiPhase } from "./tasks-ci-phase";
import { clearProviderHold, setProviderHold } from "../lib/provider-hold";
import { ciRedMessage } from "../services/review-ci-gate";
import { UNIT_CI_CHECK } from "../../shared/board-contract";
import { call, freshDb, makeCtx } from "./tasks-test-support";
import { runMigrations } from "../../scripts/lib/db/db";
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

  async function deliver(k: { files?: string[]; intent?: "no"; bar?: string; checksCommit?: string; verdict?: "ok" | "reject"; headMoves?: boolean; carried?: boolean; carriedAtLand?: boolean; spent?: boolean; noBar?: boolean; ci?: { pr: object | null; workflows?: boolean }; during?: (w: { db: Database; svc: ReturnType<typeof createTaskService>; id: string }) => void } = {}) {
    const db = new Database(":memory:");
    db.run("PRAGMA foreign_keys = OFF");
    runMigrations(db, join(import.meta.dir, "../.."));
    const svc = createTaskService(db);
    const merges: string[] = [];
    const reviewed: string[] = [];
    // A real repository whose delivery branch is past the reviewed commit: what the land reads as its head.
    let moved: string | null = null;
    let cardId = "";
    let spent = !!k.spent;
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
        landRepoPath: () => "/repo",
      } as never,
      confirmLandedOnMain: async () => true,
      deliveryCarried: async () => !!k.carriedAtLand,
      workOnMain: async () => "there",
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
          ask: async () => {
            if (k.headMoves) moved = repoAhead();
            k.during?.({ db, svc, id: cardId });
            // What `askReviewerModel` does with the CLI's own words on a spent plan.
            if (spent) { setProviderHold({ untilMs: Date.now() + 60_000, window: "usage_limit", reason: "spent" }); return null; }
            return JSON.stringify({ nonce: `n${n}`, ...answers[i++] });
          },
        };
      },
    });

    const task = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "sum of an empty list" }))!.json() as { id: string; projectId: string };
    cardId = task.id;
    db.prepare("UPDATE tasks SET status = 'in_progress', auto_merge_intent = ? WHERE id = ?").run(k.intent ?? "board", task.id);
    svc.updateBoardSettings(task.projectId, { dispatchAutoMerge: true, reviewChecks: k.noBar ? [] : [{ name: "ok", cmd: k.bar ?? "true" }] });
    createLedger(db).setMode(task.projectId, "on", Date.now());
    await call(router, "POST", `/api/sessions/s1/tasks/${task.id}/comments`, { content: "done" });
    await call(router, "PATCH", `/api/sessions/s1/tasks/${task.id}`, { status: "review", summary: "fixed", legMs: 10_000 });
    await Bun.sleep(80);

    let ciNow = k.ci;
    let later = 0;
    const facts = createTopicsFacts({
      svc, reviews, reviewRequired: () => true, turnAlive: () => false, machineBlock: () => null, quotaSpentUntil: () => null,
      landPending: () => false, repoOf: async () => "/repo", branchExists: async () => true, onMain: async () => false,
      outsideMain: async () => null,
      now: () => Date.now() + later,
      // GitHub as the case tells it: `ci.pr` is what `gh pr view` answers, null = no answer.
      run: async (argv) => {
        if (argv[0] === "gh" && argv[2] === "view" && ciNow?.pr) return { code: 0, out: JSON.stringify(ciNow.pr), err: "" };
        if (argv[1] === "ls-tree") return { code: 0, out: ciNow?.workflows === false ? "" : ".github/workflows/ci.yml\n", err: "" };
        return { code: 1, out: "", err: "no such remote" };
      },
      carried: async () => !!k.carried,
    });
    const effects = createTopicsEffects({
      svc, recover: async () => {}, relaunchLand: async () => {}, outsideMain: async () => null, changed: () => {},
      requestReview: (id, commit) => reviews.request(id, commit),
      bounceRejected: () => {},
      bounceCiRed: (id, commit, check) => api!.reviewBounce(svc.get(id)!.task.projectId, id, ciRedMessage(commit, check)),
    });
    const pass = createReconcilerPass({ ledger: createLedger(db), facts, effects, isActive: () => true });
    const round = async () => { reviews.pump(); await reviews.idle(); await pass(); await reviews.idle(); await Bun.sleep(80); };
    await round();
    const judgments = () => (db.query("SELECT COUNT(*) AS n FROM scheduled_review_judgments").get() as { n: number }).n;
    const setCi = (next: typeof k.ci) => { ciNow = next; };
    const pass_ = (ms: number) => { later += ms; };
    return { setCi, wait: pass_, id: task.id, db, merges, reviewed, round, judgments, reopenPlan: () => { spent = false; clearProviderHold(); }, sweep: async () => { await api!.sweepAutoLand(); await Bun.sleep(80); }, read: () => svc.get(task.id)!, reviews };
  }

  test("reaches done with no chat and no person, with the proof on the thread", async () => {
    const d = await deliver();
    expect(d.reviewed).toEqual([COMMIT]);
    expect(d.merges).toEqual([d.id]);
    expect(d.read().task.status).toBe("done");
    expect(d.read().comments.some((c) => c.content.includes("zz-review-probe-1.test.ts` -> exit 0"))).toBe(true);
  }, 60_000);

  const prWith = (checks: Array<{ status: string; conclusion: string }>, head = COMMIT) =>
    ({ pr: { state: "OPEN", mergeable: "MERGEABLE", headRefOid: head, statusCheckRollup: checks.map((c) => ({ name: "unit", ...c })) } });
  const RED = prWith([{ status: "COMPLETED", conclusion: "FAILURE" }]);
  const RUNNING = prWith([{ status: "IN_PROGRESS", conclusion: "" }]);
  const GREEN = prWith([{ status: "COMPLETED", conclusion: "SUCCESS" }]);
  const MINUTE = 60_000;

  test("a board with no commands: a red pull request goes back to its author, no reviewer", async () => {
    const d = await deliver({ noBar: true, ci: RED });
    expect(d.reviewed).toEqual([]);
    expect(d.read().task.status).not.toBe("review");
    expect(d.read().comments.some((c) => c.content.includes("check `unit`"))).toBe(true);
  }, 60_000);

  test("a running CI holds the reviewer, which starts once it is green", async () => {
    const d = await deliver({ noBar: true, ci: RUNNING });
    await d.round();
    expect(d.reviewed).toEqual([]);
    expect(d.read().task.status).toBe("review");
    d.setCi(GREEN);
    await d.round();
    expect(d.reviewed).toEqual([COMMIT]);
  }, 60_000);

  test("a green of another head is not the delivery's", async () => {
    const d = await deliver({ noBar: true, ci: prWith([{ status: "COMPLETED", conclusion: "SUCCESS" }], "fff9999") });
    expect(d.reviewed).toEqual([]);
  }, 60_000);

  for (const [what, ci, minutes] of [
    ["a run that never ends", RUNNING, 61],
    ["a CI that never starts", prWith([]), 16],
  ] as const) {
    test(`the wait for ${what} expires to a person, still without a reviewer`, async () => {
      const d = await deliver({ noBar: true, ci });
      d.wait(minutes * MINUTE);
      await d.round();
      expect(d.reviewed).toEqual([]);
      expect(d.db.query("SELECT reason FROM reconciler_cards").all().map((r) => (r as { reason: string }).reason).join(" ")).toContain("did not conclude");
    }, 60_000);
  }

  test("a repository with no workflow has no CI to wait for", async () => {
    const d = await deliver({ noBar: true, ci: { ...prWith([]), workflows: false } });
    expect(d.reviewed).toEqual([COMMIT]);
  }, 60_000);

  test("no pull request or a silent GitHub: reviewed as before, and the card says so", async () => {
    const d = await deliver({ noBar: true, ci: { pr: null } });
    expect(d.reviewed).toEqual([COMMIT]);
    expect(d.read().comments.some((c) => c.content.startsWith("CI della PR: non letta"))).toBe(true);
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

  test("a spent quota leaves the card waiting, never to a person", async () => {
    try {
      const d = await deliver({ spent: true });
      for (let i = 0; i < 4; i++) await d.round();
      expect(d.reviewed).toHaveLength(1);
      expect(d.read().comments.some((c) => c.content.includes("tried"))).toBe(false);
      expect(d.db.query("SELECT state FROM card_reviews").all()).toEqual([{ state: "queued" }]);
      d.reopenPlan();
      await d.round();
      expect(d.read().task.status).toBe("done");
    } finally { clearProviderHold(); }
  }, 60_000);

  const late: Array<[string, (w: { db: Database; svc: ReturnType<typeof createTaskService>; id: string }) => void]> = [
    ["a person wrote on the card", ({ svc, id }) => { svc.addComment({ taskId: id, author: "user", content: "wait, not this way" }); }],
    ["a person asked for the merge", ({ svc, id }) => { svc.setLandIntent({ taskId: id, who: "human" }); }],
    ["the board's reconciler was switched off", ({ db }) => { db.run("UPDATE reconciler_boards SET mode = 'off'"); }],
    ["the delivered commit changed", ({ db }) => { db.run("UPDATE tasks SET delivery_commit = 'fff9999'"); }],
  ];
  for (const [what, during] of late) {
    test(`a verdict that comes after ${what} does nothing and spends no more`, async () => {
      const d = await deliver({ verdict: "reject", during });
      expect(d.judgments()).toBe(1);
      expect(d.read().task.status).toBe("review");
      expect(d.read().comments.some((c) => c.content.includes("the empty list still crashes"))).toBe(false);
      expect(d.merges).toEqual([]);
    }, 60_000);
  }

  test("already in main through another pull request: closed, not reviewed, not merged", async () => {
    const d = await deliver({ carried: true });
    expect(d.read().task.status).toBe("done");
    expect(d.reviewed).toEqual([]);
    expect(d.merges).toEqual([]);
  }, 60_000);

  test("brought to main while it was reviewed: the land closes it instead of merging the old branch", async () => {
    const d = await deliver({ carriedAtLand: true });
    expect(d.read().task.status).toBe("done");
    expect(d.merges).toEqual([]);
  }, 60_000);

  test("is not reviewed past 60 reviews in a day", async () => {
    const d = await deliver({ during: undefined, spent: false, carried: false });
    d.db.run("DELETE FROM card_reviews");
    for (let i = 0; i < 60; i++) d.db.run("INSERT INTO scheduled_review_judgments (at) VALUES (?)", [Date.now()]);
    d.reviews.request(d.id, "0000000");
    await d.reviews.idle();
    expect(d.db.query("SELECT state FROM card_reviews").all()).toEqual([{ state: "queued" }]);
  }, 60_000);
});

describe("a commit that changes while the card waits for the CI", () => {
  test("is not merged unless the reconciler's reviewer cleared it", async () => {
    const db = freshDb();
    const svc = createTaskService(db);
    const landed: string[] = [];
    const phase = createCiPhase({
      svc, db, broadcast: () => undefined, cardTurnIsLive: () => false,
      landDirect: (_p, id) => { landed.push(id); return null; },
      whenLanded: () => null, tryAutoLand: async () => undefined, integrationRepo: async () => "/repo",
      integrationMeasure: async (_p, ids) => ({ measured: ids, conflicts: [], verdict: "pass" }),
      integrationCollectMs: 1,
    });
    const task = svc.create({ text: "tidy the scripts", projectId: "p1" } as never);
    db.run("CREATE TABLE IF NOT EXISTS reconciler_boards (project_id TEXT PRIMARY KEY, mode TEXT NOT NULL, updated_at INTEGER NOT NULL)");
    db.run("INSERT INTO reconciler_boards (project_id, mode, updated_at) VALUES (?, 'on', 0)", [task.projectId]);
    svc.updateBoardSettings(task.projectId, { dispatchAutoMerge: true, reviewChecks: [{ name: "unit", cmd: UNIT_CI_CHECK.cmd }] });
    db.prepare("UPDATE tasks SET status = 'review', delivery_branch = 'topics/x', delivery_commit = 'bbb2222def', checks_state = 'pass', checks_commit = 'bbb2222def', checks_json = '[]' WHERE id = ?").run(task.id);
    phase.enterCiPhase(task.projectId, task.id, { recheck: () => null });
    await Bun.sleep(150);
    expect(landed).toEqual([]);
  });
});
