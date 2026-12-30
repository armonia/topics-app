/**
 * @covers LAND-16
 * THE CI OF MAIN, THROUGH THE ROUTER: the red no card owns becomes a card (`services/main-ci-watch.ts`).
 * The sweep that already runs for the auto-land is what looks at main; no poller of its own.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTasksRouter } from "./tasks";
import { createTaskService, type TaskService } from "../services/tasks";
import { freshDb, makeCtx, call, setCiPhaseMode } from "./tasks-test-support";
import type { MainCiPort, MainCiVerdict } from "../services/main-ci-watch";
import { CLAUDE_NEWEST } from "../../shared/claude-model-id";

describe("main's CI watch", () => {
  let db: Database; let svc: TaskService;
  let verdict: MainCiVerdict; let enters: string[]; let asked: number;
  let sweep: (() => Promise<number>) | null = null;
  const SHA = "0123456789abcdef0123456789abcdef01234567";

  beforeEach(() => {
    db = setCiPhaseMode(freshDb(), "after"); svc = createTaskService(db);
    verdict = { state: "fail", failed: ["gates", "unit"], url: "https://github.example/run/42" };
    enters = []; asked = 0;
  });

  async function setup(withCiRows = true) {
    const port: MainCiPort = {
      recent: async () => { asked += 1; return [{ sha: SHA, subject: "fix a typo from a chat", at: Math.floor(Date.now() / 1000) - 3600 }]; },
      verdict: async () => verdict,
      entersAt: async (_commit, sha) => enters.includes(sha),
    };
    const router = createTasksRouter(makeCtx(db, []), undefined, {
      onAutoLand: (api: { sweepAutoLand: () => Promise<number> }) => { sweep = api.sweepAutoLand; },
      mainCiPort: async () => port,
      // The CI phase is on for the board (`after`): a mark that is not settled stays in the queue instead of being dropped.
      integrationMeasure: async (_p: string, ids: string[]) => ({ measured: ids, conflicts: [], verdict: "pass" as const, commit: "1ae9ca7e" }),
      integrationCollectMs: 60_000,
    } as Parameters<typeof createTasksRouter>[2]);
    const task = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "una card qualsiasi della board" }))!.json();
    const projectId = task.projectId as string;
    svc.updateBoardSettings(projectId, { dispatchAutoMerge: true, reviewChecks: withCiRows ? [{ name: "unit-ci", cmd: "github-ci:unit" }] : [{ name: "ok", cmd: "true" }] });
    const redCards = () => db.query("SELECT id, text, description, model, status, created_by AS by, archived FROM tasks WHERE text LIKE 'CI rossa su main%'").all() as Array<{ id: string; text: string; description: string; model: string | null; status: string; by: string; archived: number }>;
    return { projectId, redCards };
  }

  test("a red on a sha no card owns: ONE card with sha, red jobs and run link; the second sweep opens none, even once it is archived", async () => {
    const s = await setup();
    await sweep!();
    const [card, ...rest] = s.redCards();
    expect(rest).toEqual([]);
    expect(card!.text).toBe(`CI rossa su main dopo ${SHA.slice(0, 8)}: riparare`);
    expect(card!.status).toBe("todo");
    expect(card!.by).toBe("cron:main-ci");
    expect(card!.description).toContain(SHA);
    expect(card!.description).toContain("`gates`");
    expect(card!.description).toContain("https://github.example/run/42");
    expect(card!.description).toContain("--ff-only origin/main");
    expect(card!.description).toContain("gh run view <id> --log-failed");
    expect(card!.model).toBe(CLAUDE_NEWEST.sonnet);
    await sweep!();
    expect(s.redCards()).toHaveLength(1);
    db.prepare("UPDATE tasks SET archived = 1 WHERE id = ?").run(card!.id);
    await sweep!();
    expect(s.redCards()).toHaveLength(1);
  }, 30_000);

  test("a green main opens nothing", async () => {
    verdict = { state: "pass", failed: [], url: null };
    const s = await setup();
    await sweep!();
    expect(s.redCards()).toEqual([]);
  }, 30_000);

  test("a red the after rule already carries (a pending mark whose commit came in with that sha) opens nothing", async () => {
    const s = await setup();
    const owner = svc.create({ projectId: s.projectId, text: "card landata, misura in corso" });
    db.prepare("UPDATE tasks SET ci_after = ? WHERE id = ?").run(JSON.stringify({ commit: "feedface", who: "human", repo: null, at: new Date().toISOString() }), owner.id);
    enters = [SHA];
    await sweep!();
    expect(s.redCards()).toEqual([]);
    // A mark the measure settled green does not hold a red back: the measure said green, the push said red.
    db.prepare("UPDATE tasks SET ci_after = ? WHERE id = ?").run(JSON.stringify({ commit: "feedface", who: "human", repo: null, at: new Date().toISOString(), settled: "green" }), owner.id);
    await sweep!();
    expect(s.redCards()).toHaveLength(1);
  }, 30_000);

  test("a card settled `asked` (its own measure never got a verdict) does not own the red that follows (29/11)", async () => {
    const s = await setup();
    const owner = svc.create({ projectId: s.projectId, text: "card landata con check unknown, CI dopo il land senza esito" });
    db.prepare("UPDATE tasks SET ci_after = ? WHERE id = ?").run(
      JSON.stringify({ commit: "feedface", who: "human", repo: null, at: new Date().toISOString(), settled: "asked" }),
      owner.id,
    );
    enters = [SHA];
    await sweep!();
    expect(s.redCards()).toHaveLength(1); // without the fix this reads "owned" and opens nothing
  }, 30_000);

  test("a board without CI rows, or with the CI turned off, is not looked at", async () => {
    const s = await setup(false);
    await sweep!();
    expect(s.redCards()).toEqual([]);
    expect(asked).toBe(0);
    svc.updateBoardSettings(s.projectId, { reviewChecks: [{ name: "unit-ci", cmd: "github-ci:unit" }] });
    setCiPhaseMode(db, "off");
    await sweep!();
    expect(s.redCards()).toEqual([]);
    expect(asked).toBe(0);
    setCiPhaseMode(db, "before");
    await sweep!();
    expect(s.redCards()).toHaveLength(1); // the same red, now that the board looks: proof the two silences were the board's
  }, 30_000);
});

/** @covers GATE-48 */
describe("the e2e nightly's reds become cards", () => {
  let db: Database; let svc: TaskService; let sweep: (() => Promise<number>) | null = null;
  let night: string | null;

  beforeEach(() => { db = setCiPhaseMode(freshDb(), "after"); svc = createTaskService(db); night = null; });

  const outcome = (runId: string, reds: Array<[string, number, string]>, over: Record<string, unknown> = {}) => JSON.stringify({
    runId, url: `https://github.example/run/${runId}`, sha: "abc123", at: new Date().toISOString(),
    result: "failure", reds: reds.map(([file, line, title]) => ({ file, line, title })), ...over,
  });

  async function setup() {
    const port: MainCiPort = { recent: async () => [], verdict: async () => ({ state: "none", failed: [], url: null }), entersAt: async () => false, nightly: async () => night };
    const router = createTasksRouter(makeCtx(db, []), undefined, {
      onAutoLand: (api: { sweepAutoLand: () => Promise<number> }) => { sweep = api.sweepAutoLand; },
      mainCiPort: async () => port,
    } as Parameters<typeof createTasksRouter>[2]);
    const task = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "una card qualsiasi della board" }))!.json();
    svc.updateBoardSettings(task.projectId as string, { reviewChecks: [{ name: "unit-ci", cmd: "github-ci:unit" }] });
    const cards = () => db.query("SELECT id, text, description, status, created_by AS by FROM tasks WHERE created_by = 'cron:e2e-nightly' ORDER BY text").all() as Array<{ id: string; text: string; description: string; status: string; by: string }>;
    const comments = (id: string) => (db.query("SELECT content FROM task_comments WHERE task_id = ?").all(id) as Array<{ content: string }>).map((c) => c.content);
    return { cards, comments };
  }

  test("one card per red file; the same night and the next one with the same reds add nothing", async () => {
    const s = await setup();
    night = outcome("1", [["a.spec.ts", 10, "first"], ["a.spec.ts", 20, "second"], ["b.spec.ts", 5, "third"]]);
    await sweep!();
    expect(s.cards().map((c) => c.text)).toEqual(["Rosso nella notturna e2e: a.spec.ts", "Rosso nella notturna e2e: b.spec.ts"]);
    expect(s.cards()[0]!.description).toContain("a.spec.ts:20 > second");
    const before = s.comments(s.cards()[0]!.id);
    await sweep!();
    night = outcome("2", [["a.spec.ts", 12, "first"], ["a.spec.ts", 22, "second"]]); // the lines moved
    await sweep!();
    expect(s.cards()).toHaveLength(2);
    expect(s.comments(s.cards()[0]!.id)).toEqual(before);
  }, 30_000);

  test("a new red in a file whose card is open is named on it, once", async () => {
    const s = await setup();
    night = outcome("1", [["a.spec.ts", 10, "first"]]);
    await sweep!();
    night = outcome("2", [["a.spec.ts", 10, "first"], ["a.spec.ts", 30, "newcomer"]]);
    await sweep!();
    await sweep!();
    expect(s.cards()).toHaveLength(1);
    expect(s.comments(s.cards()[0]!.id).filter((c) => c.includes("newcomer"))).toHaveLength(1);
  }, 30_000);

  test("a closed card stays closed for a night started before it closed, and comes back for a later one", async () => {
    const s = await setup();
    const started = new Date(Date.now() - 3_600_000).toISOString();
    night = outcome("1", [["a.spec.ts", 10, "first"]], { at: started });
    await sweep!();
    const id = s.cards()[0]!.id;
    db.prepare("UPDATE tasks SET status = 'done', done_actor = 'agent', completed_at = ? WHERE id = ?").run(new Date().toISOString(), id);
    night = outcome("2", [["a.spec.ts", 10, "first"]], { at: started });
    await sweep!();
    expect(s.cards().map((c) => c.status)).toEqual(["done"]);
    night = outcome("3", [["a.spec.ts", 10, "first"]], { at: new Date(Date.now() + 60_000).toISOString() });
    await sweep!();
    expect(s.cards()).toHaveLength(1);
    expect(s.cards()[0]!.status).not.toBe("done");
  }, 30_000);

  test("red with no red test opens one card about the run; green and unreadable open none", async () => {
    const s = await setup();
    for (const quiet of [null, "not json", outcome("1", [], { result: "success" })]) {
      night = quiet;
      await sweep!();
    }
    expect(s.cards()).toEqual([]);
    night = outcome("2", []);
    await sweep!();
    expect(s.cards().map((c) => c.text)).toEqual(["Notturna e2e rossa senza un test rosso: riparare il giro"]);
  }, 30_000);
});
