/**
 * A NODE DELIVERY ALREADY GREEN ON GITHUB ENTERS REVIEW BY ITSELF.  @covers KANBAN-76
 *
 * The real router, meter, checks gate and dispatcher; a fake node and a fake `gh`
 * on PATH. The three measuring slots are held by deliveries whose bar waits on the
 * load brake, which is where seven green deliveries sat for hours.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createTasksRouter } from "./tasks";
import { freshDb, makeCtx, call } from "./tasks-test-support";
import { createTaskService, projectIdForPath } from "../services/tasks";
import { createTaskDispatcher, type DispatcherDeps, type TaskDispatcher } from "../services/task-dispatcher";
import { nodePreReviewRedMessage } from "../services/red-bounce";
import { _resetReleaseSpacing } from "../services/review-checks-brakes";
import { flush, nodeFake, report, MACHINE } from "../services/task-dispatcher-remote-node-test-support";

const PID = projectIdForPath("/repo");

type Settings = { ceilingMs: number };
/** `lost` = jobs whose runner vanished mid-step. */
type Ci = { head?: string; status: string; conclusion?: string; failed?: string[]; lost?: string[] };

// The fake GitHub is a shell script.
describe.skipIf(process.platform === "win32")("a node delivery and GitHub's CI, before review", () => {
  const dir = mkdtempSync(join(tmpdir(), "node-ci-review-"));
  const oldPath = process.env.PATH;
  let db: Database;
  let load = 5;
  /** One checkout is opened per measuring slot taken. */
  let checkouts = 0;
  /** What GitHub learns about a card only once its branch is pushed. */
  const onPush = new Map<string, () => void>();
  /** The run the fake GitHub lists for each commit: the list shared by the deliveries carries them all. */
  const listed = new Map<string, object>();
  const alive: Array<{ dead: boolean; dispatcher: TaskDispatcher }> = [];

  beforeAll(() => {
    writeFileSync(join(dir, "gh"), [
      "#!/bin/sh",
      // gh run list --commit <sha> ...  |  gh run list --workflow ci.yml ...  |  gh run view <id> --json jobs
      `echo "$2 $3 $4" >> "${dir}/calls.log"`,
      `if [ -f "${dir}/down" ]; then exit 1; fi`,
      `if [ "$2" = view ]; then cat "${dir}/view-$3.json"; exit; fi`,
      `if [ "$3" = --commit ]; then file="${dir}/list-$4.json"; else file="${dir}/shared.json"; fi`,
      `cat "$file" 2>/dev/null || echo '[]'`,
    ].join("\n"));
    chmodSync(join(dir, "gh"), 0o755);
    process.env.PATH = `${dir}${delimiter}${oldPath}`;
  });
  beforeEach(() => {
    rmSync(join(dir, "view-topics"), { recursive: true, force: true });
    db = freshDb();
    // The dispatcher reads two board columns the route bench does not declare.
    db.run("ALTER TABLE board_settings ADD COLUMN dispatch_fanout INTEGER");
    db.run("ALTER TABLE board_settings ADD COLUMN language TEXT");
    load = 5;
    checkouts = 0;
    onPush.clear();
    listed.clear();
    rmSync(join(dir, "calls.log"), { force: true });
    rmSync(join(dir, "down"), { force: true });
    _resetReleaseSpacing();
    // Each case starts with a GitHub that knows no run.
    for (const file of readdirSync(dir)) if (file.endsWith(".json")) rmSync(join(dir, file));
  });
  afterEach(async () => {
    // Let the stalled bars run out, then drop the servers of this case.
    load = 0;
    await Bun.sleep(300);
    for (const server of alive.splice(0)) { server.dead = true; server.dispatcher.shutdown(); }
  });
  afterAll(() => { process.env.PATH = oldPath; rmSync(dir, { recursive: true, force: true }); });

  const sha = (n: number): string => String(n).repeat(40);

  /** What GitHub answers for `commit`. */
  function github(commit: string, ci: Ci): void {
    const id = Number.parseInt(commit.slice(0, 6), 16);
    // As on GitHub, a run that concludes again has a new attempt.
    const attempt = ((listed.get(commit) as { attempt: number } | undefined)?.attempt ?? 0) + 1;
    const run = { databaseId: id, attempt, headSha: ci.head ?? commit, status: ci.status, conclusion: ci.conclusion ?? "", url: "https://github.test/run" };
    listed.set(commit, run);
    writeFileSync(join(dir, `list-${commit}.json`), JSON.stringify([run]));
    writeFileSync(join(dir, "shared.json"), JSON.stringify([...listed.values()]));
    const job = (name: string, step: { name: string; status: string; conclusion: string | null }) => ({ databaseId: id, name, status: "completed", conclusion: "failure", steps: [step] });
    writeFileSync(join(dir, `view-${id}.json`), JSON.stringify({ jobs: [
      ...(ci.failed ?? []).map((name) => job(name, { name: "Run the tests", status: "completed", conclusion: "failure" })),
      // A lost runner leaves the step it was on unfinished.
      ...(ci.lost ?? []).map((name) => job(name, { name: "Run the tests", status: "in_progress", conclusion: "" })),
      job("verdict", { name: "Red when a blocking job failed", status: "completed", conclusion: "failure" }),
    ] }));
  }

  /** The questions asked to the fake GitHub, one line each. */
  const calls = (): string[] => existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n") : [];

  /** One life of the server: router and dispatcher on the same database, as the boot wires them. */
  function boot(settings: Settings = { ceilingMs: 60_000 }, mainFailed: string[] = [], pollMs = 20) {
    const svc = createTaskService(db);
    const fake = nodeFake({
      readRun: async (runId) => report({ status: "review", dispatchState: "delivered", deliveryBranch: `topics/${runId}`, deliveryCommit: null }),
    });
    const commits = new Map<string, string>();
    let runs = 0;
    fake.node.createRun = async () => ({ runId: `run-${++runs}` });
    fake.node.plantBranch = async ({ branch }) => ({ planted: true, commit: commits.get(branch)!, commitCount: 1, reason: null });
    const late: { before?: DispatcherDeps["measureBeforeReview"]; after?: DispatcherDeps["measureDelivery"] } = {};
    const server = { dead: false } as { dead: boolean; dispatcher: TaskDispatcher };
    server.dispatcher = createTaskDispatcher({
      svc,
      resolveProject: () => ({ path: "/repo", projectStoreId: "store-1" }),
      createTopic: () => { throw new Error("a node card opens no local topic"); },
      createWorktree: async () => "wt",
      deleteWorktree: async () => {},
      runTurn: async () => undefined,
      broadcast: () => {},
      node: fake.node,
      graceMs: 0,
      retryBackoffMs: 0,
      log: () => {},
      publishBeforeReview: async () => null,
      measureBeforeReview: (id, o) => late.before!(id, o),
      measureDelivery: (id) => late.after!(id),
      measureBeforeReviewCeilingMs: settings.ceilingMs,
    });
    alive.push(server);
    const router = createTasksRouter(makeCtx(db, []), server.dispatcher, {
      // A dead process reads nothing any more: its waits never come back.
      integrationRepo: () => server.dead ? new Promise<string>(() => {}) : Promise.resolve(dir),
      nodeCiPollMs: pollMs,
      entryCiPollMs: pollMs,
      publishNodeBranch: async (taskId: string) => { onPush.get(taskId)?.(); return null; },
      mainCiPort: async () => ({
        recent: async () => [{ sha: "main", subject: "main", at: 0 }],
        verdict: async () => ({ state: mainFailed.length ? "fail" : "pass", failed: mainFailed, url: null }),
        entersAt: async () => false,
      }),
      nodeDeliveryCheckout: async (taskId: string) => {
        // Under CPU load a dropped server of an earlier case can still open one after the reset.
        if (!server.dead) checkouts += 1;
        return { cwd: dir, head: async () => svc.get(taskId)!.task.deliveryCommit, release: async () => {} };
      },
      checksMemoryFloor: {
        // Measurable, as on the Mac: an unmeasured machine releases every command at once.
        held: () => ({ measurable: true, latestGB: 8, heldGB: 8, coveredMs: 60_000 }),
        swap: () => ({ sustained: false, pagesReadBackPerS: null, debtGBPerMin: null, swapPct: null, coveredMs: 0 }),
        floorGB: () => 0,
        loadPerCore: () => load,
        pollMs: 20,
      },
      onAutoLand: (api: { measureNodeDeliveryBeforeReview: DispatcherDeps["measureBeforeReview"]; measureNodeDelivery: DispatcherDeps["measureDelivery"] }) => {
        late.before = api.measureNodeDeliveryBeforeReview;
        late.after = api.measureNodeDelivery;
      },
    } as unknown as Parameters<typeof createTasksRouter>[2]);
    return { svc, router, dispatcher: server.dispatcher, server, commits };
  }

  async function board(settings?: Settings, mainFailed?: string[], pollMs?: number) {
    db.run("INSERT OR IGNORE INTO machines (id) VALUES (?)", [MACHINE]);
    const server = boot(settings, mainFailed, pollMs);
    server.svc.updateBoardSettings(PID, { autoDispatch: true, dispatchUseWorktree: true, dispatchFanOut: 1 });
    server.svc.setGlobalCap({ auto: false, max: 9 });
    await call(server.router, "PATCH", `/api/boards/${PID}/settings`, { reviewChecks: [{ name: "bar", cmd: "exit 0" }] });
    return server;
  }

  /** A card of the node, launched there and delivered with `commit`: `n` numbers the run. */
  async function deliver(server: ReturnType<typeof boot>, n: number, seeded: (id: string) => void = () => {}): Promise<string> {
    const id = `card-${n}`;
    const ts = new Date().toISOString();
    server.commits.set(`topics/run-${n}`, sha(n));
    db.run(
      `INSERT INTO tasks (id, project_id, text, description, status, created_at, updated_at, dispatch_attempts, machine_id)
       VALUES (?, ?, 'a node delivery', '', 'todo', ?, ?, 0, ?)`,
      [id, PID, ts, ts, MACHINE],
    );
    seeded(id);
    await server.dispatcher.tick(PID);
    await flush();
    await server.dispatcher.reconcile({ reason: "poll" });
    return id;
  }

  async function until(what: () => boolean, ms = 4000): Promise<void> {
    const end = Date.now() + ms;
    while (!what() && Date.now() < end) await Bun.sleep(20);
    expect(what()).toBe(true);
  }

  const card = (server: ReturnType<typeof boot>, id: string) => server.svc.get(id)!.task;
  const said = (server: ReturnType<typeof boot>, id: string): string => server.svc.get(id)!.comments.map((c) => c.content).join("\n");
  const row = (id: string) => db.query("SELECT review_wait_until AS until FROM tasks WHERE id = ?").get(id) as { until: string | null };

  /** Three deliveries with no CI, each holding a slot while its bar waits for the load to drop. */
  async function fillSlots(server: ReturnType<typeof boot>): Promise<string[]> {
    const ids = [await deliver(server, 1), await deliver(server, 2), await deliver(server, 3)];
    await until(() => checkouts === 3);
    return ids;
  }

  test("three slots stalled under load: a fourth delivery green on its commit enters review at once", async () => {
    const server = await board();
    const stalled = await fillSlots(server);
    github(sha(4), { status: "completed", conclusion: "success" });
    const fourth = await deliver(server, 4);
    await until(() => card(server, fourth).status === "review");
    expect(card(server, fourth).checksState).toBeNull();
    expect(said(server, fourth)).toContain("verde");
    expect(stalled.map((id) => card(server, id).status)).toEqual(["in_progress", "in_progress", "in_progress"]);
  });

  test("a green of another commit does not count: the delivery stays in the queue", async () => {
    const server = await board();
    await fillSlots(server);
    github(sha(4), { status: "completed", conclusion: "success", head: sha(9) });
    const fourth = await deliver(server, 4);
    await Bun.sleep(400);
    expect(card(server, fourth).status).toBe("in_progress");
  });

  test("a board with no commands: the node delivery waits for its pull request CI, and a red goes back", async () => {
    const server = await board();
    await call(server.router, "PATCH", `/api/boards/${PID}/settings`, { reviewChecks: [] });
    mkdirSync(join(dir, "view-topics"), { recursive: true });
    const pr = (status: string, conclusion: string) => writeFileSync(join(dir, "view-topics", "run-1.json"),
      JSON.stringify({ state: "OPEN", headRefOid: sha(1), statusCheckRollup: [{ name: "unit", status, conclusion }] }));
    pr("IN_PROGRESS", "");
    const id = await deliver(server, 1);
    await Bun.sleep(300);
    expect(card(server, id).status).toBe("in_progress");
    pr("COMPLETED", "FAILURE");
    await until(() => card(server, id).status === "todo");
    expect(said(server, id)).toContain("check `unit`");
    expect(checkouts).toBe(0);
  });

  test("a red CI goes back to the agent with the failed check's name, no slot taken", async () => {
    const server = await board();
    await fillSlots(server);
    github(sha(4), { status: "completed", conclusion: "failure", failed: ["unit"] });
    const fourth = await deliver(server, 4);
    await until(() => card(server, fourth).status === "todo");
    expect(said(server, fourth)).toContain("**unit**");
    expect(said(server, fourth)).not.toContain("**verdict**");
    expect(said(server, fourth)).toContain("(1 di 3)");
  });

  test("GitHub learns of the commit only when the branch is pushed: it is pushed, then read", async () => {
    const server = await board();
    await fillSlots(server);
    onPush.set("card-4", () => github(sha(4), { status: "completed", conclusion: "success" }));
    const fourth = await deliver(server, 4);
    await until(() => card(server, fourth).status === "review");
    expect(checkouts).toBe(3);
  });

  test("CI with no verdict at first and green while the card queues: it leaves the queue", async () => {
    const server = await board();
    await fillSlots(server);
    github(sha(4), { status: "completed", conclusion: "cancelled" });
    const fourth = await deliver(server, 4);
    await Bun.sleep(200);
    expect(card(server, fourth).status).toBe("in_progress");
    github(sha(4), { status: "completed", conclusion: "success" });
    await until(() => card(server, fourth).status === "review");
    expect(checkouts).toBe(3);
  });

  test("a red main shows under its own job names is not sent back to the agent", async () => {
    const server = await board(undefined, ["unit", "gates-2", "check"]);
    github(sha(1), { status: "completed", conclusion: "failure", failed: ["pr-unit", "pr-guards", "check"] });
    const id = await deliver(server, 1);
    await until(() => card(server, id).status === "review");
    expect(said(server, id)).toContain("ereditato da main");
  });

  test("red again after the last refusal: the card goes on, still naming the check", async () => {
    const server = await board();
    github(sha(1), { status: "completed", conclusion: "failure", failed: ["unit"] });
    const id = await deliver(server, 1, (card) => {
      for (let n = 1; n <= 3; n++) server.svc.addComment({ taskId: card, author: "system", content: nodePreReviewRedMessage(n, "red") });
    });
    await until(() => card(server, id).status === "review");
    expect(said(server, id)).toContain("**unit**");
  });

  test("only the aggregating jobs red is no verdict: the card is not sent back", async () => {
    const server = await board();
    load = 0;
    github(sha(1), { status: "completed", conclusion: "failure", failed: [] });
    const id = await deliver(server, 1);
    await until(() => card(server, id).status === "review");
    expect(said(server, id)).not.toContain("CI di GitHub rossa");
  });

  test("a lost runner is the machine's red: the card is not sent back", async () => {
    const server = await board();
    load = 0;
    github(sha(1), { status: "completed", conclusion: "failure", lost: ["unit (2)"] });
    const id = await deliver(server, 1);
    await until(() => card(server, id).status === "review");
    expect(said(server, id)).not.toContain("CI di GitHub rossa");
  });

  test("a red of the code beside a lost runner goes back naming only the code's job", async () => {
    const server = await board();
    github(sha(1), { status: "completed", conclusion: "failure", failed: ["pr-unit"], lost: ["unit (2)"] });
    const id = await deliver(server, 1);
    await until(() => card(server, id).status === "todo");
    expect(said(server, id)).toContain("**pr-unit**");
    expect(said(server, id)).not.toContain("**unit (2)**");
  });

  test("deliveries waiting for CI share one list: each asks about its commit once", async () => {
    const server = await board(undefined, undefined, 300);
    for (let n = 1; n <= 3; n++) github(sha(n), { status: "in_progress" });
    const ids = [await deliver(server, 1), await deliver(server, 2), await deliver(server, 3)];
    await until(() => ids.every((id) => said(server, id).includes("CI di GitHub in corso")));
    const before = calls().length;
    await Bun.sleep(900);
    const later = calls().slice(before);
    expect(later.filter((c) => c.startsWith("list --commit"))).toEqual([]);
    // Three deliveries reading every 300 ms, a list that lasts 100 ms: at most one list per read.
    expect(later.length).toBeGreaterThan(0);
    expect(later.length).toBeLessThanOrEqual(9);
    for (let n = 1; n <= 3; n++) expect(calls().filter((c) => c === `list --commit ${sha(n)}`)).toHaveLength(1);
    github(sha(2), { status: "completed", conclusion: "success" });
    await until(() => card(server, ids[1]!).status === "review");
  });

  test("GitHub not answering for a while does not end the wait for a CI seen running", async () => {
    const server = await board(undefined, undefined, 100);
    github(sha(1), { status: "in_progress" });
    const id = await deliver(server, 1);
    await until(() => said(server, id).includes("CI di GitHub in corso"));
    writeFileSync(join(dir, "down"), "");
    await Bun.sleep(400);
    expect(checkouts).toBe(0);
    expect(card(server, id).status).toBe("in_progress");
    rmSync(join(dir, "down"));
    github(sha(1), { status: "completed", conclusion: "success" });
    await until(() => card(server, id).status === "review");
  });

  test("a restart in the middle of the measure, after the queue wait ran out, still measures", async () => {
    const first = await board();
    const id = await deliver(first, 1);
    await until(() => checkouts === 1);
    first.server.dead = true;
    first.dispatcher.shutdown();
    load = 0;

    const second = boot();
    await second.dispatcher.reconcile({ reason: "boot" });
    await until(() => card(second, id).status === "review");
    expect(card(second, id).checksState).toBe("pass");
  });

  for (const outcome of ["green", "red"] as const) {
    test(`a restart while CI runs: the ceiling is not started over, and the ${outcome} verdict is the same`, async () => {
      const first = await board();
      github(sha(1), { status: "in_progress" });
      const id = await deliver(first, 1);
      await until(() => said(first, id).includes("CI di GitHub in corso"));
      const written = row(id).until;
      expect(written).not.toBeNull();
      expect(card(first, id).checksState).toBeNull();

      first.server.dead = true;
      first.dispatcher.shutdown();
      const second = boot();
      await second.dispatcher.reconcile({ reason: "boot" });
      await Bun.sleep(200);
      expect(row(id).until).toBe(written);
      expect(card(second, id).status).toBe("in_progress");

      github(sha(1), outcome === "green" ? { status: "completed", conclusion: "success" } : { status: "completed", conclusion: "failure", failed: ["gates"] });
      await until(() => card(second, id).status === (outcome === "green" ? "review" : "todo"));
      if (outcome === "red") expect(said(second, id)).toContain("**gates**");
    });
  }

  test("a restart after the ceiling passed: no new wait, the card goes to review with the reason", async () => {
    const first = await board();
    github(sha(1), { status: "in_progress" });
    const id = await deliver(first, 1);
    await until(() => row(id).until !== null);
    first.server.dead = true;
    first.dispatcher.shutdown();
    db.run("UPDATE tasks SET review_wait_until = ? WHERE id = ?", [new Date(Date.now() - 1000).toISOString(), id]);

    const second = boot();
    await second.dispatcher.reconcile({ reason: "boot" });
    await until(() => card(second, id).status === "review");
    expect(said(second, id)).toContain("oltre il tetto");
  });

  test("the queue has a ceiling: with no slot and no CI the card goes to review, saying why", async () => {
    const server = await board({ ceilingMs: 1500 });
    await fillSlots(server);
    const fourth = await deliver(server, 4);
    await until(() => card(server, fourth).status === "review");
    expect(said(server, fourth)).toContain("ricontrollo la CI");
    expect(said(server, fourth)).toContain("oltre il tetto");
    // It never took a slot: the fourth checkout was never opened.
    expect(checkouts).toBe(3);
  });
});
