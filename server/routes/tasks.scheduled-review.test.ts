/**
 * THE SCHEDULED REVIEW, THROUGH THE REAL WIRING: sweepAutoLand -> the pass -> the shared land verdict.
 *
 * The decisions are pinned in `services/scheduled-review.test.ts` with fake doors. These cases run the
 * router's own sweep over a real card and real service, with only the checkout, the reviewer model and
 * git replaced (`scheduledReviewDoors`): a green card is cleared and lands, a red one goes back to its agent
 * with the file named, a reviewer's reject stops a card whose tests are green.
 *
 * @covers LAND-17
 * @covers KANBAN-REVIEW-REQUESTS-01
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTasksRouter } from "./tasks";
import { createTaskService, type TaskService } from "../services/tasks";
import { writeWorkflowRules } from "../services/board-workflow";
import type { Task } from "../services/task-shapes";
import type { InspectionReport, SenseVerdict } from "../services/scheduled-review";
import type { ChecksGate } from "../services/checks-gate";
import { freshDb, makeCtx, call } from "./tasks-test-support";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const MERGED = {
  status: "merged", commit: "a5f83e0e", branch: "topics/auto", repoPath: "/repo",
  touchedClient: false, touchedServer: true, touchedNative: false,
  landedNotLive: false, checkoutBranch: "main", deliveryDrift: null, realigned: null,
};

let sweep: (() => Promise<number>) | null = null;

describe("the scheduled review, end to end through the sweep", () => {
  let db: Database; let svc: TaskService; let merges: string[];
  const cwd = mkdtempSync(join(tmpdir(), "tasks-scheduled-review-"));
  beforeEach(() => { db = freshDb(); svc = createTaskService(db); merges = []; });
  afterAll(() => { rmSync(cwd, { recursive: true, force: true }); });

  async function deliverAndSweep(doors: { inspect: InspectionReport; sense?: SenseVerdict; onMain?: boolean; sentBack?: boolean; ci?: object; outside?: string }, files: string[] = ["server/lib/git-numstat.ts", "server/lib/git-numstat.test.ts"]) {
    const router = createTasksRouter(makeCtx(db, []), undefined, {
      taskCheckoutRef: async () => ({ cwd, commit: "abc1234" }),
      realignForChecks: async () => ({ ok: true, note: null }),
      taskDeliveryRef: async () => ({ branch: "topics/auto", commit: "abc1234", repoPath: "/repo" }),
      ownCommitFiles: async () => files.map((path) => ({ path, added: true })),
      deliveryFiles: async () => files,
      deliveryReferenced: async () => [],
      integrationRepo: async () => "/repo",
      branchOutsideMain: async () => doors.outside ?? null,
      liveTurnCount: () => 0,
      reviewCiRun: async () => (doors.ci ? { code: 0, out: JSON.stringify(doors.ci) } : { code: 1, out: "" }),
      autoLandPollMs: 5,
      scheduledReviewDoors: {
        inspect: async () => doors.inspect,
        sense: async () => doors.sense ?? { kind: "ok", note: "does what the card asks" },
        falseMainClaims: async () => [],
        onMain: async () => doors.onMain ?? false,
      },
      onAutoLand: (api: { sweepAutoLand: () => Promise<number> }) => { sweep = api.sweepAutoLand; },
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
      stampLanding: async () => undefined,
    } as Parameters<typeof createTasksRouter>[2]);
    const task = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "riordina gli script" }))!.json();
    svc.updateBoardSettings(task.projectId, { dispatchAutoMerge: true, reviewChecks: [{ name: "ok", cmd: "true" }] });
    // The rule is the board's, off by default: this one turns it on.
    db.run("CREATE TABLE IF NOT EXISTS board_workflow_rules (scope TEXT PRIMARY KEY, ci_phase INTEGER, person_paths TEXT, scheduled_review_minutes INTEGER, reviewer_models TEXT, updated_at TEXT NOT NULL)");
    writeWorkflowRules(db, "*", { scheduledReviewMinutes: 10 }, new Date().toISOString());
    // A delivery whose bar is green on its commit (the bar itself is the gate's business, measured elsewhere).
    const bar = JSON.stringify([{ name: "ok", cmd: "true", ok: true, code: 0, ms: 1, timedOut: false }]);
    db.prepare("UPDATE tasks SET status = 'review', delivery_branch = 'topics/auto', delivery_commit = 'abc1234', checks_state = 'pass', checks_commit = 'abc1234', checks_json = ? WHERE id = ?").run(bar, task.id);
    // With the rule on, a green bar alone does not land the card: the review's row is missing.
    await sweep!();
    await Bun.sleep(80);
    expect(merges).toEqual([]);
    expect(svc.get(task.id)!.task.status).toBe("review");
    if (doors.sentBack) db.prepare("UPDATE tasks SET prior_commit = 'abc1234' WHERE id = ?").run(task.id);
    // The card has waited longer than the interval.
    db.prepare("UPDATE tasks SET review_at = ? WHERE id = ?").run(new Date(Date.now() - 3_600_000).toISOString(), task.id);
    await sweep!();
    await Bun.sleep(200);
    return { id: task.id as string, read: () => svc.get(task.id)! };
  }

  const pr = (status: string, conclusion: string) =>
    ({ state: "OPEN", mergeable: "MERGEABLE", headRefOid: "abc1234", statusCheckRollup: [{ name: "unit", status, conclusion }] });

  test("a red pull request goes back to its agent before the reviewer model", async () => {
    const d = await deliverAndSweep({ inspect: { kind: "green", tested: [] }, ci: pr("COMPLETED", "FAILURE") });
    expect(merges).toEqual([]);
    expect(d.read().task.status).not.toBe("review");
    expect(d.read().comments.some((c) => c.content.includes("check `unit`"))).toBe(true);
  });

  // @covers LAND-05
  test("a delivery on main with a commit left on its branch stays in review and says which", async () => {
    const d = await deliverAndSweep({ inspect: { kind: "green", tested: [] }, onMain: true, outside: "a11fee0000aa" });
    expect(d.read().task.status).toBe("review");
    expect(d.read().comments.some((c) => c.content.includes("a11fee0000"))).toBe(true);
  });

  test("a running CI holds the reviewer", async () => {
    const d = await deliverAndSweep({ inspect: { kind: "green", tested: [] }, ci: pr("IN_PROGRESS", "") });
    expect(merges).toEqual([]);
    expect(d.read().task.status).toBe("review");
  });

  test("a technical card with a green bar and a green review lands with no person in between", async () => {
    const d = await deliverAndSweep({ inspect: { kind: "green", tested: ["server/lib/git-numstat.test.ts"] } });
    expect(d.read().task.checks?.some((r) => r.cmd.startsWith("scheduled-review:") && r.ok)).toBe(true);
    await sweep!(); await Bun.sleep(120);
    expect(merges).toEqual([d.id]);
    expect(d.read().task.status).toBe("done");
  }, 30_000);

  /** @covers KANBAN-REVIEW-REQUESTS-02 */
  test("three reads with no verdict leave the card to a person, said on the card", async () => {
    const d = await deliverAndSweep({ inspect: { kind: "green", tested: [] }, sense: { kind: "unmeasured", why: "an ok with no outcome line for the requests" } });
    const stopped = () => d.read().comments.filter((c) => c.content.includes("3 tentativi"));
    expect([stopped().length, d.read().task.waitOnPerson]).toEqual([0, undefined]);
    for (let read = 2; read <= 4; read++) {
      db.run("UPDATE tasks SET ai_review_reminded_at = NULL WHERE id = ?", [d.id]);
      await sweep!();
      await Bun.sleep(200);
    }
    expect(stopped().length).toBe(1);
    expect(stopped()[0]!.content).toContain("no outcome line");
    expect(d.read().task.waitOnPerson).toEqual({ reason: "review" });
    expect(d.read().task.status).toBe("review");
    expect((db.query("SELECT COUNT(*) AS n FROM scheduled_review_outcomes WHERE task_id = ?").get(d.id) as { n: number }).n).toBe(3);
    expect(merges).toEqual([]);
  }, 30_000);

  test("a red test goes back to the agent with the file and the test named", async () => {
    const d = await deliverAndSweep({ inspect: { kind: "red", failures: [{ file: "server/lib/git-numstat.test.ts", test: "counts lines" }] } });
    expect(merges).toEqual([]);
    const after = d.read();
    expect(after.task.status).not.toBe("review");
    const said = after.comments.map((c) => c.content).join("\n");
    expect(said).toContain("server/lib/git-numstat.test.ts");
    expect(said).toContain("counts lines");
  }, 30_000);

  test("green tests but a reviewer's reject: the card goes back, nothing lands", async () => {
    const d = await deliverAndSweep({ inspect: { kind: "green", tested: [] }, sense: { kind: "reject", why: "it counts cards in review as taking places" } });
    await sweep!(); await Bun.sleep(80);
    expect(merges).toEqual([]);
    expect(d.read().task.status).not.toBe("review");
    expect(d.read().comments.map((c) => c.content).join("\n")).toContain("taking places");
  }, 30_000);

  test("a premise already on main closes the card with git's proof, through the real close", async () => {
    const d = await deliverAndSweep({ inspect: { kind: "green", tested: [] }, onMain: true });
    expect(merges).toEqual([]);
    expect(d.read().task.status).toBe("done");
    expect(d.read().comments.map((c) => c.content).join("\n")).toContain("origin/main");
  }, 30_000);

  test("the same premise on a card sent back on that commit is not closed by the proof, it gets the ordinary review", async () => {
    const d = await deliverAndSweep({ inspect: { kind: "green", tested: [] }, onMain: true, sentBack: true });
    expect(d.read().comments.map((c) => c.content).join("\n")).not.toContain("senza land");
  }, 30_000);

  test("a delivery in a person's place is never decided by the pass", async () => {
    const d = await deliverAndSweep({ inspect: { kind: "green", tested: [] } }, ["client/src/App.tsx"]);
    await sweep!(); await Bun.sleep(80);
    expect(merges).toEqual([]);
    expect(d.read().task.status).toBe("review");
  }, 30_000);
});

describe("the scheduled review: places, triggers and repeats", () => {
  let db: Database; let svc: TaskService; let inspected: string[]; let passes: { running: number; peak: number };
  /** Ends the inspections of a `held` setup: the test decides when a pass is over, not a number of ms a loaded runner outlives. */
  let letGo: () => void;
  let gate: ChecksGate | undefined;
  let floor: { held: { measurable: boolean; latestGB: number | null; heldGB: number | null; coveredMs: number }; swap: boolean; load: number } | undefined;
  const cwd = mkdtempSync(join(tmpdir(), "tasks-scheduled-review-lanes-"));
  afterAll(() => { rmSync(cwd, { recursive: true, force: true }); delete process.env.TOPICS_CHECKS_LANES; });

  async function setup(ids: number, lanes = 3, held = false) {
    process.env.TOPICS_CHECKS_LANES = String(lanes);
    db = freshDb(); svc = createTaskService(db); floor = undefined;
    // Of this setup alone: a pass of the case before that is still going counts on its own.
    const seen: string[] = []; const count = { running: 0, peak: 0 };
    inspected = seen; passes = count;
    const over = new Promise<void>((resolve) => { letGo = resolve; });
    const router = createTasksRouter(makeCtx(db, []), undefined, {
      taskCheckoutRef: async () => ({ cwd, commit: "abc1234" }),
      realignForChecks: async () => ({ ok: true, note: null }),
      taskDeliveryRef: async () => ({ branch: "topics/auto", commit: "abc1234", repoPath: "/repo" }),
      ownCommitFiles: async () => [{ path: "server/lib/a.ts", added: true }],
      deliveryFiles: async () => ["server/lib/a.ts"],
      deliveryReferenced: async () => [],
      integrationRepo: async () => "/repo",
      liveTurnCount: () => 0,
      autoLandPollMs: 5,
      checksMemoryFloor: { held: () => floor!.held, swap: () => ({ sustained: floor!.swap, pagesReadBackPerS: null, debtGBPerMin: null, swapPct: null, coveredMs: 0 }), floorGB: () => 3, loadPerCore: () => floor!.load } as never,
      scheduledReviewDoors: {
        inspect: async (c: { id: string }) => {
          seen.push(c.id); count.running += 1; count.peak = Math.max(count.peak, count.running);
          await (held ? over : Bun.sleep(150));
          count.running -= 1;
          return { kind: "green", tested: [] } as InspectionReport;
        },
        sense: async () => ({ kind: "ok", note: "fine" }) as SenseVerdict,
        falseMainClaims: async () => [],
        onMain: async () => false,
      },
      onChecksGate: (g: ChecksGate) => { gate = g; },
      onAutoLand: (api: { sweepAutoLand: () => Promise<number>; startScheduledPassOnGreen: (t: Task) => void }) => {
        sweep = api.sweepAutoLand;
        // The router's own service carries this same hook; a second service on the same db stands in for it here.
        svc = createTaskService(db, { onChecksPass: api.startScheduledPassOnGreen });
      },
      autoMerge: { tryMerge: async () => ({ status: "skipped", code: "auto-land-stopped", reason: "held" }), buildClient: async () => ({ code: 0, stderr: "" }) } as never,
      confirmLandedOnMain: async () => true,
      stampLanding: async () => undefined,
    } as Parameters<typeof createTasksRouter>[2]);
    const cards: string[] = [];
    for (let i = 0; i < ids; i++) cards.push((await (await call(router, "POST", "/api/sessions/s1/tasks", { text: `card ${i}` }))!.json()).id);
    const projectId = (svc.get(cards[0]!)!.task).projectId;
    svc.updateBoardSettings(projectId, { dispatchAutoMerge: true, reviewChecks: [{ name: "ok", cmd: "true" }] });
    db.run("CREATE TABLE IF NOT EXISTS board_workflow_rules (scope TEXT PRIMARY KEY, ci_phase INTEGER, person_paths TEXT, scheduled_review_minutes INTEGER, reviewer_models TEXT, updated_at TEXT NOT NULL)");
    writeWorkflowRules(db, "*", { scheduledReviewMinutes: 10 }, new Date().toISOString());
    return cards;
  }
  // Polls a condition every 10 ms up to a deadline: a fixed sleep is a race on a loaded runner.
  const until = async (cond: () => boolean, ms = 5000) => { const end = Date.now() + ms; while (!cond() && Date.now() < end) await Bun.sleep(10); };
  const bar = JSON.stringify([{ name: "ok", cmd: "true", ok: true, code: 0, ms: 1, timedOut: false }]);
  const toGreenReview = (id: string, extraBar = bar) => db.prepare("UPDATE tasks SET status = 'review', review_at = ?, delivery_branch = 'topics/auto', delivery_commit = 'abc1234', checks_state = 'pass', checks_commit = 'abc1234', checks_json = ? WHERE id = ?").run(new Date(Date.now() - 3_600_000).toISOString(), extraBar, id);

  test("three green cards in review are passed together", async () => {
    const ids = await setup(4, 3, true);
    for (const id of ids) toGreenReview(id);
    await sweep!();
    await until(() => passes.running === 3);
    expect(passes).toEqual({ running: 3, peak: 3 });
    letGo();
    await Bun.sleep(400);
  }, 30_000);

  test("a card whose commit already has its verdict row does not run the tests again; a row of another commit does", async () => {
    const [same, other] = await setup(2);
    toGreenReview(same!, JSON.stringify([{ name: "ok", cmd: "true", ok: true, code: 0, ms: 1, timedOut: false }, { name: "Revisione a orario", cmd: "scheduled-review:abc1234", ok: true, code: 0, ms: 0, timedOut: false }]));
    toGreenReview(other!, JSON.stringify([{ name: "ok", cmd: "true", ok: true, code: 0, ms: 1, timedOut: false }, { name: "Revisione a orario", cmd: "scheduled-review:0badc0de", ok: true, code: 0, ms: 0, timedOut: false }]));
    await sweep!();
    await until(() => inspected.length >= 1);
    await Bun.sleep(100); // a wrong second start would land in this window
    expect(inspected).toEqual([other!]);
  }, 30_000);

  test("the bar turning green starts the pass without a sweep", async () => {
    const [id] = await setup(1);
    db.prepare("UPDATE tasks SET status = 'review', review_at = ?, delivery_branch = 'topics/auto', delivery_commit = 'abc1234', checks_state = 'running', checks_commit = 'abc1234' WHERE id = ?").run(new Date().toISOString(), id);
    svc.recordChecks({ taskId: id!, state: "pass", commit: "abc1234", runs: JSON.parse(bar) });
    await until(() => inspected.length >= 1);
    expect(inspected).toEqual([id!]);
    await Bun.sleep(200); // let the inspection settle before the next test resets the counters
  }, 30_000);

  test.each([1, 2])("the bar turning green inside the leg that measured it still starts the pass: %i lanes", async (lanes) => {
    const [id] = await setup(1, lanes);
    db.prepare("UPDATE tasks SET status = 'review', review_at = ?, delivery_branch = 'topics/auto', delivery_commit = 'abc1234', checks_state = 'running', checks_commit = 'abc1234' WHERE id = ?").run(new Date().toISOString(), id);
    // The green lands while the leg still holds its lane, as in tasks-checks-delivery.
    await gate!.leg("delivery-check", { commit: null, legMs: 10, run: async () => {
      svc.recordChecks({ taskId: id!, state: "pass", commit: "abc1234", runs: JSON.parse(bar) });
      await Bun.sleep(30);
      return null;
    } });
    await until(() => inspected.length >= 1);
    expect(inspected).toEqual([id!]);
    await Bun.sleep(200);
  }, 30_000);

  test("the passes share the checks gate's lanes: two lanes mean two passes, not three", async () => {
    const ids = await setup(3, 2, true);
    for (const id of ids) toGreenReview(id);
    await sweep!();
    await until(() => passes.running === 2);
    expect(passes).toEqual({ running: 2, peak: 2 });
    letGo();
    await Bun.sleep(400);
  }, 30_000);

  test.each([[1, 0], [2, 1]])("a delivery check holding a lane leaves the passes less room: %i lanes, one check, %i passes", async (lanes, expected) => {
    const ids = await setup(3, lanes, true);
    for (const id of ids) toGreenReview(id);
    let release = () => {};
    void gate!.leg("delivery-check", { commit: null, legMs: 10, run: () => new Promise((resolve) => { release = () => resolve(null); }) });
    await until(() => gate!.runningCount() === 1);
    expect(gate!.runningCount()).toBe(1);
    await sweep!();
    await until(() => inspected.length >= expected);
    await Bun.sleep(100); // an extra start beyond the expected ones would land in this window
    expect(inspected.length).toBe(expected);
    release();
    letGo();
    await Bun.sleep(400);
  }, 30_000);

  test("the daily cap of model judgments holds across a reload and lifts as the window slides", async () => {
    const [id] = await setup(1);
    toGreenReview(id!);
    const hour = 3_600_000;
    // 60 judgments, the oldest 23 hours ago: the table is the memory, so a fresh router sees them.
    for (let i = 0; i < 60; i++) db.run("INSERT INTO scheduled_review_judgments (at) VALUES (?)", [Date.now() - (i === 0 ? 23 * hour : hour)]);
    await sweep!();
    await Bun.sleep(150);
    expect(inspected).toEqual([]);
    // The window slides: the oldest falls out and a pass runs.
    db.run("UPDATE scheduled_review_judgments SET at = ? WHERE at = (SELECT MIN(at) FROM scheduled_review_judgments)", [Date.now() - 25 * hour]);
    await sweep!();
    await until(() => inspected.length >= 1);
    expect(inspected).toEqual([id!]);
    await Bun.sleep(200);
  }, 30_000);

  test.each([
    ["memory under the floor", { held: { measurable: true, latestGB: 1, heldGB: 1, coveredMs: 60_000 }, swap: false, load: 0.2 }],
    ["sustained swap", { held: { measurable: true, latestGB: 9, heldGB: 9, coveredMs: 60_000 }, swap: true, load: 0.2 }],
    ["load over the ceiling", { held: { measurable: true, latestGB: 9, heldGB: 9, coveredMs: 60_000 }, swap: false, load: 3 }],
  ])("no pass starts while the machine is held back: %s", async (_name, held) => {
    const ids = await setup(3);
    for (const id of ids) toGreenReview(id);
    floor = held;
    await sweep!();
    await Bun.sleep(150);
    expect(inspected).toEqual([]);
    // The brake lifts: the next sweep takes the cards.
    floor = { held: { measurable: true, latestGB: 9, heldGB: 9, coveredMs: 60_000 }, swap: false, load: 0.2 };
    await sweep!();
    await until(() => inspected.length >= 3);
    expect(inspected.length).toBe(3);
    await Bun.sleep(300);
  }, 30_000);
});

// ── T5: the reviewer covers classes, through the real routes ──────────────────────────────────────────────────

describe("the scheduled review with reviewerCovers, end to end", () => {
  let db: Database; let svc: TaskService; let merges: string[]; let sensed: Array<{ chunk?: { index: number; of: number }; mustDecide?: string }>;
  let verdictFor: (o?: { mustDecide?: string }) => SenseVerdict;
  let chunks: number;
  let router: ReturnType<typeof createTasksRouter>;
  const cwd = mkdtempSync(join(tmpdir(), "tasks-scheduled-review-covers-"));
  afterAll(() => { rmSync(cwd, { recursive: true, force: true }); });

  async function setup(opts: { bar: boolean }) {
    db = freshDb(); svc = createTaskService(db); merges = []; sensed = []; chunks = 1;
    verdictFor = () => ({ kind: "ok", note: "does what the card asks" });
    db.run("CREATE TABLE IF NOT EXISTS board_workflow_rules (scope TEXT PRIMARY KEY, ci_phase INTEGER, person_paths TEXT, scheduled_review_minutes INTEGER, reviewer_models TEXT, reviewer_covers TEXT, updated_at TEXT NOT NULL)");
    db.run("CREATE TABLE IF NOT EXISTS scheduled_review_outcomes (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, commit_sha TEXT, outcome TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', at TEXT NOT NULL)");
    db.run("CREATE TABLE IF NOT EXISTS scheduled_review_judgments (at INTEGER NOT NULL)");
    router = createTasksRouter(makeCtx(db, []), undefined, {
      taskCheckoutRef: async () => ({ cwd, commit: "abc1234" }),
      realignForChecks: async () => ({ ok: true, note: null }),
      taskDeliveryRef: async () => ({ branch: "topics/auto", commit: "abc1234", repoPath: "/repo" }),
      ownCommitFiles: async () => [{ path: "server/lib/a.ts", added: true }],
      deliveryFiles: async () => ["server/lib/a.ts"],
      deliveryReferenced: async () => [],
      integrationRepo: async () => "/repo",
      liveTurnCount: () => 0,
      autoLandPollMs: 5,
      scheduledReviewDoors: {
        inspect: async () => ({ kind: "green", tested: [] }) as InspectionReport,
        sense: async (_c: unknown, _f: unknown, o?: { chunk?: { index: number; of: number }; mustDecide?: string }) => { sensed.push({ chunk: o?.chunk, mustDecide: o?.mustDecide }); return verdictFor(o); },
        diffChunks: async () => chunks,
        falseMainClaims: async () => [],
        onMain: async () => false,
      },
      onAutoLand: (api: { sweepAutoLand: () => Promise<number> }) => { sweep = api.sweepAutoLand; },
      autoMerge: {
        tryMerge: async (taskId: string) => { merges.push(taskId); return MERGED; },
        buildClient: async () => ({ code: 0, stderr: "" }),
      } as never,
      confirmLandedOnMain: async () => true,
      stampLanding: async () => undefined,
    } as Parameters<typeof createTasksRouter>[2]);
    const task = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "riordina gli script" }))!.json();
    svc.updateBoardSettings(task.projectId, { dispatchAutoMerge: true, reviewChecks: opts.bar ? [{ name: "ok", cmd: "true" }] : [] });
    return task as { id: string; projectId: string };
  }
  const putRules = (body: unknown, scope = "*") => call(router, "PUT", `/api/boards/${scope}/workflow`, body);
  const rowsOf = (id: string) => db.query("SELECT outcome, reason, commit_sha AS sha FROM scheduled_review_outcomes WHERE task_id = ?").all(id) as Array<{ outcome: string; reason: string; sha: string | null }>;
  const oldReview = (id: string) => db.prepare("UPDATE tasks SET review_at = ? WHERE id = ?").run(new Date(Date.now() - 3_600_000).toISOString(), id);
  const deliver = (id: string, state: "pass" | null) => {
    const bar = state ? JSON.stringify([{ name: "ok", cmd: "true", ok: true, code: 0, ms: 1, timedOut: false }]) : null;
    db.prepare("UPDATE tasks SET status = 'review', delivery_branch = 'topics/auto', delivery_commit = 'abc1234', checks_state = ?, checks_commit = ?, checks_json = ? WHERE id = ?").run(state, state ? "abc1234" : null, bar, id);
    oldReview(id);
  };
  const settle = async () => { await sweep!(); await Bun.sleep(200); };

  test("the PUT takes the list, folds it, and refuses a bad one with a 400; GET gives it back", async () => {
    await setup({ bar: true });
    const ok = await putRules({ reviewerCovers: ["Decision", "visual", "decision"] });
    expect(ok!.status).toBe(200);
    expect((await ok!.json()).rules.reviewerCovers).toEqual(["decision", "visual"]);
    expect((await (await call(router, "GET", "/api/boards/*/workflow"))!.json()).ownRules.reviewerCovers).toEqual(["decision", "visual"]);
    for (const bad of ["decision", [7], ["has space"], Array.from({ length: 21 }, (_, i) => `c${i}`)]) {
      expect((await putRules({ reviewerCovers: bad }))!.status).toBe(400);
    }
    // null inherits again, and a row with nothing left is gone.
    const cleared = await putRules({ reviewerCovers: null });
    expect(cleared!.status).toBe(200);
    expect((await cleared!.json()).rules.reviewerCovers).toBeUndefined();
  }, 30_000);

  test("a covered class the reviewer first handed to a person is decided, and lands; every outcome is in the table", async () => {
    const task = await setup({ bar: true });
    await putRules({ scheduledReviewMinutes: 10, reviewerCovers: ["decision"] });
    verdictFor = (o) => (o?.mustDecide ? { kind: "ok", note: "the first design fits" } : { kind: "person", why: "a design choice", class: "decision" });
    deliver(task.id, "pass");
    await settle(); await settle(); await settle();
    expect(sensed.some((s) => s.mustDecide === "decision")).toBe(true);
    expect(merges).toEqual([task.id]);
    expect(rowsOf(task.id).map((r) => r.outcome)).toContain("landed");
    expect(rowsOf(task.id)[0]!.sha).toBe("abc1234");
  }, 30_000);

  test("money stays with a person even when the board lists it: the table says so", async () => {
    const task = await setup({ bar: true });
    await putRules({ scheduledReviewMinutes: 10, reviewerCovers: ["money", "decision"] });
    verdictFor = () => ({ kind: "person", why: "it changes the plan price", class: "money" });
    deliver(task.id, "pass");
    await settle(); await settle();
    expect(merges).toEqual([]);
    expect(svc.get(task.id)!.task.status).toBe("review");
    expect(rowsOf(task.id).some((r) => r.outcome === "person" && r.reason.startsWith("money"))).toBe(true);
  }, 30_000);

  test("a diff in three pieces is read piece by piece, and a delivery that cannot be cut goes back to be split", async () => {
    const task = await setup({ bar: true });
    await putRules({ scheduledReviewMinutes: 10, reviewerCovers: ["decision"] });
    chunks = 3;
    deliver(task.id, "pass");
    await settle(); await settle(); await settle();
    expect(sensed.filter((s) => s.chunk).map((s) => s.chunk!.index).slice(0, 3)).toEqual([1, 2, 3]);
    expect(merges).toEqual([task.id]);

    const big = await setup({ bar: true });
    await putRules({ scheduledReviewMinutes: 10, reviewerCovers: ["decision"] });
    chunks = 0;
    deliver(big.id, "pass");
    await settle();
    expect(merges).toEqual([]);
    const after = svc.get(big.id)!;
    expect(after.task.status).not.toBe("review");
    expect(after.comments.map((c) => c.content).join("\n")).toContain("Spezzala");
    expect(after.task.humanAsk ?? "").toBe("");
  }, 30_000);

  test("a board with no bar: the pass judges by merge-tree and sense, writes its row, and the land stays a gesture", async () => {
    const task = await setup({ bar: false });
    await putRules({ scheduledReviewMinutes: 10, reviewerCovers: ["decision"] });
    deliver(task.id, null);
    await settle(); await settle();
    // Cleared, but the shared verdict refuses a board with no bar: nothing merged by itself.
    expect(db.query("SELECT checks_json FROM tasks WHERE id = ?").get(task.id)).toMatchObject({ checks_json: expect.stringContaining("scheduled-review:abc1234") });
    expect(merges).toEqual([]);
    expect(svc.get(task.id)!.task.status).toBe("review");
    expect(rowsOf(task.id).map((r) => r.outcome)).toContain("held");
  }, 30_000);

  test("without the list the same board is left exactly as it was: no pass, no row", async () => {
    const task = await setup({ bar: false });
    await putRules({ scheduledReviewMinutes: 10 });
    deliver(task.id, null);
    await settle();
    expect(sensed).toEqual([]);
    expect(rowsOf(task.id)).toEqual([]);
  }, 30_000);

  const noDelivery = (id: string) => db.prepare("UPDATE tasks SET status = 'review', delivery_branch = NULL, delivery_commit = NULL, checks_state = NULL, review_at = ? WHERE id = ?").run(new Date(Date.now() - 3_600_000).toISOString(), id);
  const say = async (id: string, author: string, content: string) => { svc.addComment({ taskId: id, author, kind: "comment", content }); };

  test("a card with no branch closes on the agent's proof in the thread, and never lands anything", async () => {
    const task = await setup({ bar: true });
    await putRules({ scheduledReviewMinutes: 10, reviewerCovers: ["decision"] });
    await say(task.id, "agent", "Misurato: git gc spende 40 s.\nProva: `bun run bench:backup` exit 0");
    noDelivery(task.id);
    await settle();
    expect(svc.get(task.id)!.task.status).toBe("done");
    expect(merges).toEqual([]);
    expect(rowsOf(task.id)).toEqual([{ outcome: "closed", reason: expect.stringContaining("bench:backup"), sha: null }]);
  }, 30_000);

  test("a card with no branch is not closed when a person wrote after the delivery, or when its title touches money", async () => {
    const spoke = await setup({ bar: true });
    await putRules({ scheduledReviewMinutes: 10, reviewerCovers: ["decision"] });
    await say(spoke.id, "agent", "Misurato.\nProva: `bun run bench:backup` exit 0");
    noDelivery(spoke.id);
    await Bun.sleep(5);
    await say(spoke.id, "user", "Aspetta, guarda anche sabato.");
    await settle();
    expect(svc.get(spoke.id)!.task.status).toBe("review");
    expect(rowsOf(spoke.id).map((r) => r.outcome)).toEqual(["person"]);

    const money = await setup({ bar: true });
    await putRules({ scheduledReviewMinutes: 10, reviewerCovers: ["decision"] });
    db.prepare("UPDATE tasks SET text = ? WHERE id = ?").run("Quanto costa il backup al mese in euro?", money.id);
    await say(money.id, "agent", "Misurato.\nProva: `bun run bench:backup` exit 0");
    noDelivery(money.id);
    await settle();
    expect(svc.get(money.id)!.task.status).toBe("review");
    expect(rowsOf(money.id).map((r) => r.outcome)).toEqual(["person"]);
  }, 30_000);

  test("a card with no branch and no proof goes back to its agent with what to write", async () => {
    const task = await setup({ bar: true });
    await putRules({ scheduledReviewMinutes: 10, reviewerCovers: ["decision"] });
    await say(task.id, "agent", "Ho guardato, sembra a posto.");
    noDelivery(task.id);
    await settle();
    const after = svc.get(task.id)!;
    expect(after.task.status).not.toBe("review");
    expect(after.comments.map((c) => c.content).join("\n")).toContain("prova");
  }, 30_000);
});

describe("the scheduled review: the real sense door, with the PR read and the model replaced", () => {
  const repo = mkdtempSync(join(tmpdir(), "tasks-scheduled-review-sense-"));
  const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, env: gitEnv() }).stdout.toString().trim();
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
  git("add", "a.ts");
  git("commit", "-q", "-m", "delivery");
  const sha = git("rev-parse", "HEAD");
  afterAll(() => { rmSync(repo, { recursive: true, force: true }); });

  async function setup(verdict: SenseVerdict) {
    const db = freshDb();
    const svc = createTaskService(db);
    const prompts: string[] = [];
    const pr = { body: "first body" };
    let pass: () => Promise<number> = async () => 0;
    const router = createTasksRouter(makeCtx(db, []), undefined, {
      taskCheckoutRef: async () => ({ cwd: repo, commit: sha }),
      realignForChecks: async () => ({ ok: true, note: null }),
      taskDeliveryRef: async () => ({ branch: "topics/auto", commit: sha, repoPath: repo }),
      ownCommitFiles: async () => [{ path: "a.ts", added: true }],
      deliveryFiles: async () => ["server/lib/a.ts"],
      deliveryReferenced: async () => [],
      integrationRepo: async () => repo,
      liveTurnCount: () => 0,
      autoLandPollMs: 5,
      scheduledReviewDoors: {
        inspect: async () => ({ kind: "green", tested: [] }) as InspectionReport,
        falseMainClaims: async () => [],
        onMain: async () => false,
        prBody: async () => pr.body,
        runSense: async (prompt) => { prompts.push(prompt); return verdict; },
      },
      onAutoLand: (api: { sweepAutoLand: () => Promise<number> }) => { pass = api.sweepAutoLand; },
      autoMerge: { tryMerge: async () => ({ status: "skipped", code: "auto-land-stopped", reason: "held" }), buildClient: async () => ({ code: 0, stderr: "" }) } as never,
      confirmLandedOnMain: async () => true,
      stampLanding: async () => undefined,
    } as Parameters<typeof createTasksRouter>[2]);
    const id = (await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "say why" }))!.json()).id as string;
    svc.updateBoardSettings(svc.get(id)!.task.projectId, { dispatchAutoMerge: true, reviewChecks: [{ name: "ok", cmd: "true" }] });
    db.run("CREATE TABLE IF NOT EXISTS board_workflow_rules (scope TEXT PRIMARY KEY, ci_phase INTEGER, person_paths TEXT, scheduled_review_minutes INTEGER, reviewer_models TEXT, updated_at TEXT NOT NULL)");
    writeWorkflowRules(db, "*", { scheduledReviewMinutes: 10 }, new Date().toISOString());
    const bar = JSON.stringify([{ name: "ok", cmd: "true", ok: true, code: 0, ms: 1, timedOut: false }]);
    const deliver = async (done: () => boolean) => {
      db.prepare("UPDATE tasks SET status = 'review', review_at = ?, ai_review_reminded_at = NULL, delivery_branch = 'topics/auto', delivery_commit = ?, checks_state = 'pass', checks_commit = ?, checks_json = ? WHERE id = ?").run(new Date(Date.now() - 3_600_000).toISOString(), sha, sha, bar, id);
      await pass();
      const end = Date.now() + 10_000;
      while (!done() && Date.now() < end) await Bun.sleep(10);
      await Bun.sleep(100);
    };
    const left = () => svc.get(id)!.task.status !== "review";
    const say = (author: string, content: string, kind: "comment" | "service") => { svc.addComment({ taskId: id, author, content, kind }); };
    const leftAt = () => (db.query("SELECT ai_review_person_commit AS at FROM tasks WHERE id = ?").get(id) as { at: string | null }).at;
    return { deliver, left, prompts, pr, say, leftAt, read: () => svc.get(id)! };
  }

  test("the same commit is judged again only when the PR body changed", async () => {
    const d = await setup({ kind: "reject", why: "write the reason in the PR" });
    await d.deliver(d.left);
    expect(d.prompts).toHaveLength(1);
    expect(d.prompts[0]).toContain("first body");
    await d.deliver(d.left);
    expect(d.prompts).toHaveLength(1);
    expect(d.read().comments.map((c) => c.content).join("\n")).toContain("lo stesso commit");
    d.pr.body = "first body, and the reason";
    await d.deliver(d.left);
    expect(d.prompts).toHaveLength(2);
    expect(d.prompts[1]).toContain("and the reason");
  }, 60_000);

  test("with the three send-backs spent the card says so, and the model is not asked again until a person speaks", async () => {
    const d = await setup({ kind: "reject", why: "the export is missing" });
    for (let round = 1; round <= 3; round++) d.say("system", `Rimandata dal ripasso a orario (giro ${round} di 3).`, "service");
    const notes = () => d.read().comments.filter((c) => c.content.startsWith("Ripasso a orario fermo sul commit"));
    await d.deliver(() => notes().length > 0);
    expect(d.prompts).toHaveLength(1);
    expect(notes().map((c) => c.content)).toEqual([expect.stringContaining("the export is missing")]);
    expect(d.leftAt()).toBe(sha);
    for (let pass = 0; pass < 2; pass++) await d.deliver(() => true);
    expect(d.prompts).toHaveLength(1);
    d.say("user", "try again", "comment");
    await d.deliver(d.left);
    expect(d.prompts).toHaveLength(2);
  }, 60_000);

  test("an ok with no list of the requests clears nothing", async () => {
    for (const note of ["il diff fa ciò che chiede la card", "fatta: a\nnon fatta: b"]) { // allow-italian: the reviewer's vocabulary
      const d = await setup({ kind: "ok", note });
      await d.deliver(() => d.prompts.length > 0);
      expect(d.read().task.checks?.some((r) => r.cmd.startsWith("scheduled-review:"))).toBeFalsy();
    }
  }, 60_000);

  test("the row of an ok verdict keeps the whole list", async () => {
    const note = Array.from({ length: 12 }, (_, i) => `fatta: request ${i} (prova: server/lib/a.ts, case ${i})`).join("\n");
    const d = await setup({ kind: "ok", note });
    const row = () => d.read().task.checks?.find((r) => r.cmd.startsWith("scheduled-review:"));
    await d.deliver(() => !!row());
    expect(row()?.tail).toBe(note);
  }, 60_000);
});
