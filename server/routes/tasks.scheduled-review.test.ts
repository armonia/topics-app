/**
 * THE SCHEDULED REVIEW, THROUGH THE REAL WIRING: sweepAutoLand -> the pass -> the shared land verdict.
 *
 * The decisions are pinned in `services/scheduled-review.test.ts` with fake doors. These cases run the
 * router's own sweep over a real card and real service, with only the checkout, the reviewer model and
 * git replaced (`scheduledReviewDoors`): a green card is cleared and lands, a red one goes back to its agent
 * with the file named, a reviewer's reject stops a card whose tests are green.
 *
 * @covers LAND-17
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTasksRouter } from "./tasks";
import { createTaskService, type TaskService } from "../services/tasks";
import { writeWorkflowRules } from "../services/board-workflow";
import type { Task } from "../services/task-shapes";
import type { InspectionReport, SenseVerdict } from "../services/scheduled-review";
import type { ChecksGate } from "../services/checks-gate";
import { freshDb, makeCtx, call } from "./tasks-test-support";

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

  async function deliverAndSweep(doors: { inspect: InspectionReport; sense?: SenseVerdict; onMain?: boolean; sentBack?: boolean }, files: string[] = ["server/lib/git-numstat.ts", "server/lib/git-numstat.test.ts"]) {
    const router = createTasksRouter(makeCtx(db, []), undefined, {
      taskCheckoutRef: async () => ({ cwd, commit: "abc1234" }),
      realignForChecks: async () => ({ ok: true, note: null }),
      taskDeliveryRef: async () => ({ branch: "topics/auto", commit: "abc1234", repoPath: "/repo" }),
      ownCommitFiles: async () => files.map((path) => ({ path, added: true })),
      deliveryFiles: async () => files,
      deliveryReferenced: async () => [],
      integrationRepo: async () => "/repo",
      liveTurnCount: () => 0,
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

  test("a technical card with a green bar and a green review lands with no person in between", async () => {
    const d = await deliverAndSweep({ inspect: { kind: "green", tested: ["server/lib/git-numstat.test.ts"] } });
    expect(d.read().task.checks?.some((r) => r.cmd.startsWith("scheduled-review:") && r.ok)).toBe(true);
    await sweep!(); await Bun.sleep(120);
    expect(merges).toEqual([d.id]);
    expect(d.read().task.status).toBe("done");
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
  let db: Database; let svc: TaskService; let inspected: string[]; let running: number; let peak: number;
  let gate: ChecksGate | undefined;
  let floor: { held: { measurable: boolean; latestGB: number | null; heldGB: number | null; coveredMs: number }; swap: boolean; load: number } | undefined;
  const cwd = mkdtempSync(join(tmpdir(), "tasks-scheduled-review-lanes-"));
  afterAll(() => { rmSync(cwd, { recursive: true, force: true }); delete process.env.TOPICS_CHECKS_LANES; });

  async function setup(ids: number, lanes = 3) {
    process.env.TOPICS_CHECKS_LANES = String(lanes);
    db = freshDb(); svc = createTaskService(db); inspected = []; running = 0; peak = 0; floor = undefined;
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
          inspected.push(c.id); running += 1; peak = Math.max(peak, running);
          await Bun.sleep(150);
          running -= 1;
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
  const bar = JSON.stringify([{ name: "ok", cmd: "true", ok: true, code: 0, ms: 1, timedOut: false }]);
  const toGreenReview = (id: string, extraBar = bar) => db.prepare("UPDATE tasks SET status = 'review', review_at = ?, delivery_branch = 'topics/auto', delivery_commit = 'abc1234', checks_state = 'pass', checks_commit = 'abc1234', checks_json = ? WHERE id = ?").run(new Date(Date.now() - 3_600_000).toISOString(), extraBar, id);

  test("three green cards in review are passed together", async () => {
    const ids = await setup(4);
    for (const id of ids) toGreenReview(id);
    await sweep!();
    await Bun.sleep(100);
    expect(running).toBe(3);
    expect(peak).toBe(3);
    await Bun.sleep(400);
  }, 30_000);

  test("a card whose commit already has its verdict row does not run the tests again; a row of another commit does", async () => {
    const [same, other] = await setup(2);
    toGreenReview(same!, JSON.stringify([{ name: "ok", cmd: "true", ok: true, code: 0, ms: 1, timedOut: false }, { name: "Revisione a orario", cmd: "scheduled-review:abc1234", ok: true, code: 0, ms: 0, timedOut: false }]));
    toGreenReview(other!, JSON.stringify([{ name: "ok", cmd: "true", ok: true, code: 0, ms: 1, timedOut: false }, { name: "Revisione a orario", cmd: "scheduled-review:0badc0de", ok: true, code: 0, ms: 0, timedOut: false }]));
    await sweep!();
    await Bun.sleep(500);
    expect(inspected).toEqual([other!]);
  }, 30_000);

  test("the bar turning green starts the pass without a sweep", async () => {
    const [id] = await setup(1);
    db.prepare("UPDATE tasks SET status = 'review', review_at = ?, delivery_branch = 'topics/auto', delivery_commit = 'abc1234', checks_state = 'running', checks_commit = 'abc1234' WHERE id = ?").run(new Date().toISOString(), id);
    svc.recordChecks({ taskId: id!, state: "pass", commit: "abc1234", runs: JSON.parse(bar) });
    await Bun.sleep(800);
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
    await Bun.sleep(900);
    expect(inspected).toEqual([id!]);
    await Bun.sleep(200);
  }, 30_000);

  test("the passes share the checks gate's lanes: two lanes mean two passes, not three", async () => {
    const ids = await setup(3, 2);
    for (const id of ids) toGreenReview(id);
    await sweep!();
    await Bun.sleep(100);
    expect(running).toBe(2);
    expect(peak).toBe(2);
    await Bun.sleep(400);
  }, 30_000);

  test.each([[1, 0], [2, 1]])("a delivery check holding a lane leaves the passes less room: %i lanes, one check, %i passes", async (lanes, expected) => {
    const ids = await setup(3, lanes);
    for (const id of ids) toGreenReview(id);
    let release = () => {};
    void gate!.leg("delivery-check", { commit: null, legMs: 10, run: () => new Promise((resolve) => { release = () => resolve(null); }) });
    await Bun.sleep(20);
    expect(gate!.runningCount()).toBe(1);
    await sweep!();
    await Bun.sleep(100);
    expect(inspected.length).toBe(expected);
    release();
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
    await Bun.sleep(150);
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
    await Bun.sleep(150);
    expect(inspected.length).toBe(3);
    await Bun.sleep(300);
  }, 30_000);
});
