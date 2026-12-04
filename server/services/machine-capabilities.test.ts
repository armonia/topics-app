/**
 * MACHINE-20: machines declare what they have, work declares what it needs.
 * Each case enters through the real entry point: the dispatcher's tick (the
 * overflow harness), the schedule engine's tick, the jobs service, the
 * pre-switch route, and the migration file run against a synthetic DB.
 *
 * @covers MACHINE-20
 */
import { describe, expect, it, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { harness, PC, settleTwoRounds } from "./task-dispatcher-overflow.harness";
import { capabilitiesFromWire, capabilityWaitReason, parseRequires, presentSecretNames, type MachineCapabilities } from "./machine-capabilities";
import { createScheduleEngine, type ActionExecutor, type StartResult } from "../schedule/engine";
import { createJobsService } from "../schedule/jobs-service";
import { createCardAction } from "../schedule/card-action";
import { createTaskService } from "./tasks";
import { freshDb as freshTasksDb, PID as TASKS_PID } from "./tasks-test-db";
import { handlePrimaryCheck, handlePrimarySwitch } from "../routes/primary-switch-trigger";

const LINUX: MachineCapabilities = { os: "linux", tools: ["git"], secrets: [] };
const MACOS: MachineCapabilities = { os: "macos", tools: ["git", "launchctl"], secrets: ["GH_TOKEN"] };
const WINDOWS: MachineCapabilities = { os: "windows", tools: ["git"], secrets: [] };

/** A card's text and its declared needs, written through the service like the API does. */
function card(h: ReturnType<typeof harness>, id: string, text: string, requires?: string[] | null) {
  h.seed(id);
  h.db.run("UPDATE tasks SET text = ?, description = NULL WHERE id = ?", [text, id]);
  if (requires !== undefined) h.svc.update({ taskId: id, actor: "human", by: "owner", patch: { requires } });
}

describe("a card that needs macOS on a Linux primary", () => {
  it("waits with «serve macOS: aspetta il Mac» while the Mac is off, and starts there when it comes back", async () => {
    const opts = { floor: false, localCaps: LINUX, pcCaps: MACOS, pcOnline: false };
    const h = harness(opts);
    card(h, "needs-mac", "rinnova il plist dell'agente", ["os:macos"]);
    await settleTwoRounds(h);

    expect(h.task("needs-mac").status).toBe("todo");
    expect(h.task("needs-mac").dispatchError).toBe("serve macOS: aspetta il Mac");
    expect(h.turns).toEqual([]);
    expect(h.created).toEqual([]);

    // The Mac is back as a node: the card goes there, never to the cloud (Linux).
    opts.pcOnline = true;
    await settleTwoRounds(h);
    expect(h.created.map((c) => c.originTaskId)).toEqual(["needs-mac"]);
    expect(h.task("needs-mac").machineId).toBe(PC);
    expect(h.turns).toEqual([]);
  });

  it("an undeclared card on the same server starts here as before", async () => {
    const h = harness({ floor: false, localCaps: LINUX, pcCaps: MACOS, pcOnline: false, cloudOnline: false });
    card(h, "free", "aggiorna il README");
    await settleTwoRounds(h);
    expect(h.turns.length).toBe(1);
  });
});

describe("the card bar: a declared list replaces the text rule", () => {
  it("a card citing two folders as an example, declared, takes the node's free seat", async () => {
    const h = harness({ floor: false, localCaps: MACOS, pcCaps: WINDOWS, cloudOnline: false });
    card(h, "two-folders", "come esempio, cartelle come ~/Documents e /Users/someone/Downloads nel testo dell'help", []);
    await settleTwoRounds(h);
    expect(h.created.map((c) => c.originTaskId)).toEqual(["two-folders"]);
    expect(h.turns).toEqual([]);
  });

  it("a card that must change a LaunchAgents plist stays on the Mac, and no node lacking macOS takes it", async () => {
    const h = harness({ floor: false, localCaps: MACOS, pcCaps: WINDOWS });
    card(h, "plist", "modifica ~/Library/LaunchAgents/com.example.agent.plist", ["os:macos"]);
    await settleTwoRounds(h);
    expect(h.created).toEqual([]);
    expect(h.turns.length).toBe(1);
  });

  it("an undeclared card naming a LaunchAgents path stays here, with ONE line saying why and how to free it", async () => {
    const h = harness({ floor: false, localCaps: MACOS, pcCaps: WINDOWS, cloudOnline: false });
    card(h, "undeclared-plist", "modifica ~/Library/LaunchAgents/com.example.agent.plist");
    await settleTwoRounds(h);
    await h.tick();
    expect(h.created).toEqual([]);
    const lines = h.svc.get("undeclared-plist")!.comments.filter((c) => c.content.startsWith("Resta su questa macchina"));
    expect(lines.length).toBe(1);
    expect(lines[0]!.content).toContain("~/Library/LaunchAgents/com.example.agent.plist");
    expect(lines[0]!.content).toContain("requires");
  });

  it("a path inside the card's own project repo never holds it", async () => {
    const h = harness({ floor: false, localCaps: MACOS, pcCaps: WINDOWS, cloudOnline: false, repoPath: join(homedir(), "repos", "alpha") });
    card(h, "repo-path", "correggi ~/repos/alpha/server/index.ts e " + join(homedir(), "repos", "alpha", "README.md"));
    await settleTwoRounds(h);
    expect(h.created.map((c) => c.originTaskId)).toEqual(["repo-path"]);
    expect(h.svc.get("repo-path")!.comments.some((c) => c.content.startsWith("Resta su questa macchina"))).toBe(false);
  });
});

describe("requires on the wire", () => {
  test("parseRequires keeps valid tokens sorted and refuses the rest", () => {
    expect(parseRequires(["tool:git", "os:macos", "tool:git"])).toEqual({ ok: true, value: ["os:macos", "tool:git"] });
    expect(parseRequires(null)).toEqual({ ok: true, value: null });
    expect(parseRequires([]).ok).toBe(true);
    expect(parseRequires("os:macos").ok).toBe(false);
    expect(parseRequires(["os:amiga"]).ok).toBe(false);
    expect(parseRequires(["secret:"]).ok).toBe(false);
  });

  test("a capability report from a node drops what is malformed", () => {
    expect(capabilitiesFromWire({ os: "darwin", tools: ["git", "rm -rf /", 3], secrets: ["GH_TOKEN", "bad name"] }))
      .toEqual({ os: "macos", tools: ["git"], secrets: ["GH_TOKEN"] });
    expect(capabilitiesFromWire("nope")).toBeNull();
  });

  test("secret names on macOS are looked up without -w: a value is never read", async () => {
    const calls: string[][] = [];
    const dir = join(import.meta.dir, "__no_state__");
    const names = await presentSecretNames({ stateDir: dir, platform: "darwin", run: async (argv) => { calls.push(argv); return 0; } });
    for (const argv of calls) expect(argv).not.toContain("-w");
    expect(Array.isArray(names)).toBe(true);
  });

  test("the reason names the machine that has it, except for macOS alone", () => {
    expect(capabilityWaitReason(["os:macos"], "Studio")).toBe("serve macOS: aspetta il Mac");
    expect(capabilityWaitReason(["secret:GH_TOKEN"], "Studio")).toBe("serve il segreto GH_TOKEN: aspetta Studio");
  });
});

describe("scheduled jobs", () => {
  const MIGRATIONS = join(import.meta.dir, "../db/migrations");
  const migrate = (db: Database) => {
    for (const file of ["20261014225051-scheduled-cards.sql", "20261121105631-scheduled-jobs.sql", "20261126180000-scheduled-delivery-guards.sql", "20261128222054-scheduled-jobs-next-run-zone.sql", "20261129120000-scheduled-jobs-shadow.sql"]) db.run(readFileSync(join(MIGRATIONS, file), "utf8"));
  };
  const COMMAND = { kind: "command", argv: ["echo"], stdin: null, cwd: null, env: {}, timeoutSec: 60 };
  function fakeCommand() {
    const launched: string[] = [];
    const executor: ActionExecutor = { atomic: false, start(_job, run): StartResult { launched.push(run.occurrenceKey); return { status: "running", processRef: "p" }; } };
    return { executor, launched };
  }

  test("a command job that needs a secret this machine lacks is skipped with the reason, and runs where it has it", () => {
    const db = freshTasksDb();
    migrate(db);
    let clock = new Date("2026-01-01T00:00:00.000Z");
    const { executor, launched } = fakeCommand();
    let caps: MachineCapabilities = LINUX;
    const engine = createScheduleEngine(db, { executors: { command: executor }, now: () => clock, capabilities: () => caps });
    const jobs = createJobsService(db, { engine, projectPath: () => "/tmp", now: () => clock } as never);
    const job = jobs.create({ name: "backup", projectId: TASKS_PID, schedule: { kind: "every", minutes: 10 }, action: COMMAND, policy: { requires: ["secret:GH_TOKEN"] } });
    clock = new Date(Date.parse(job.nextRunAt!) + 5_000);
    engine.tick();
    expect(launched).toEqual([]);
    const run = db.query("SELECT status, cause, reason FROM scheduled_job_runs WHERE job_id = ?").get(job.id) as { status: string; cause: string; reason: string };
    expect(run).toEqual({ status: "skipped", cause: "capability", reason: "serve il segreto GH_TOKEN: aspetta una macchina che lo abbia" });

    caps = MACOS;
    clock = new Date(clock.getTime() + 10 * 60_000);
    engine.tick();
    expect(launched.length).toBe(1);
  });

  test("policy.requires is validated when the job is saved", () => {
    const db = freshTasksDb();
    migrate(db);
    const engine = createScheduleEngine(db, { executors: {} });
    const jobs = createJobsService(db, { engine, projectPath: () => "/tmp" } as never);
    expect(() => jobs.create({ name: "x", projectId: TASKS_PID, schedule: { kind: "every", minutes: 10 }, action: COMMAND, policy: { requires: ["os:beos"] } })).toThrow(/policy.requires/);
  });

  test("a card job's card carries the job's requires, so the dispatcher routes it", () => {
    const db = freshTasksDb();
    migrate(db);
    let clock = new Date("2026-01-01T00:00:00.000Z");
    const svc = createTaskService(db, { now: () => clock.toISOString() });
    const engine = createScheduleEngine(db, { executors: { card: createCardAction(db, svc) }, now: () => clock, capabilities: () => LINUX });
    // Card jobs are born from the scheduled cards, not from the jobs service: the row as the store keeps it.
    db.prepare(`INSERT INTO scheduled_jobs (id, name, project_id, schedule_json, action_json, policy_json, enabled, next_run_at, created_at, updated_at)
      VALUES ('giro', 'giro', ?, '{"kind":"every","minutes":10}', ?, '{"requires":["os:macos"]}', 1, '2026-01-01T00:10:00.000Z', ?, ?)`)
      .run(TASKS_PID, JSON.stringify({ kind: "card", text: "giro sul Mac", status: "todo", labels: [] }), clock.toISOString(), clock.toISOString());
    clock = new Date("2026-01-01T00:10:05.000Z");
    const out = engine.tick();
    expect(out.created.length).toBe(1);
    expect(svc.get(out.created[0]!)!.task.requires).toEqual(["os:macos"]);
  });
});

describe("the pre-switch check", () => {
  function primaryDb() {
    const db = freshTasksDb();
    for (const file of ["20261014225051-scheduled-cards.sql", "20261121105631-scheduled-jobs.sql", "20261126180000-scheduled-delivery-guards.sql", "20261128222054-scheduled-jobs-next-run-zone.sql", "20261129120000-scheduled-jobs-shadow.sql"]) db.run(readFileSync(join(import.meta.dir, "../db/migrations", file), "utf8"));
    const at = "2026-01-01T00:00:00.000Z";
    const add = (id: string, policy: unknown, enabled = 1) => db.prepare(`INSERT INTO scheduled_jobs (id, name, project_id, schedule_json, action_json, policy_json, enabled, next_run_at, created_at, updated_at)
      VALUES (?, ?, NULL, '{"kind":"every","minutes":10}', '{"kind":"command","argv":["echo"]}', ?, ?, NULL, ?, ?)`).run(id, id, JSON.stringify(policy), enabled, at, at);
    add("mail-digest", { requires: ["secret:GH_TOKEN", "tool:git"] });
    add("undeclared", {});
    add("paused-one", { requires: ["secret:OTHER"] }, 0);
    return db;
  }
  const store = (caps: MachineCapabilities | undefined) => ({
    upsertLocal: () => ({ id: "here" }),
    list: () => [{ id: "here", name: "Here", hostname: "here", platform: "darwin" }, { id: "srv", name: "server", hostname: "srv.local", platform: "linux", ...(caps ? { capabilities: caps } : {}) }],
  });
  const ask = (machine: string) => new Request("http://x/__daemon/primary-check", { method: "POST", body: JSON.stringify({ machine }) });

  test("names the enabled job and the secret the target lacks; ok when nothing is missing", async () => {
    const db = primaryDb();
    const res = await handlePrimaryCheck(ask("server"), { ctx: { db, machineStore: store(LINUX) } as never });
    const body = await res.json() as { ok: boolean; gaps: { jobId: string; name: string; missing: string[] }[] };
    expect(body.ok).toBe(false);
    expect(body.gaps).toEqual([{ jobId: "mail-digest", name: "mail-digest", missing: ["secret:GH_TOKEN"] }]);

    const fine = await (await handlePrimaryCheck(ask("srv.local"), { ctx: { db, machineStore: store({ os: "linux", tools: ["git"], secrets: ["GH_TOKEN"] }) } as never })).json() as { ok: boolean };
    expect(fine.ok).toBe(true);
  });

  test("a machine that never reported has only its OS: a declared secret is missing", async () => {
    const db = primaryDb();
    const body = await (await handlePrimaryCheck(ask("server"), { ctx: { db, machineStore: store(undefined) } as never })).json() as { gaps: { missing: string[] }[] };
    expect(body.gaps[0]!.missing).toEqual(["secret:GH_TOKEN", "tool:git"]);
  });

  test("switch refuses before anything moves when a job would lose a secret", async () => {
    const db = primaryDb();
    const req = new Request("http://x/__daemon/primary-switch", { method: "POST", body: JSON.stringify({ machine: "server" }) });
    const res = await handlePrimarySwitch(req, { ctx: { db, machineStore: store(LINUX) } } as never);
    expect(res.status).toBe(409);
    const body = await res.json() as { code: string; error: string };
    expect(body.code).toBe("capability_missing");
    expect(body.error).toContain("mail-digest: manca il segreto GH_TOKEN");
  });
});

describe("the tasks.requires migration", () => {
  test("adds a nullable requires column to a tasks table that has data", () => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE tasks (id TEXT PRIMARY KEY, text TEXT NOT NULL)");
    db.run("INSERT INTO tasks (id, text) VALUES ('t1', 'old card')");
    db.run(readFileSync(join(import.meta.dir, "../db/migrations/20261204152558-task-requires.sql"), "utf8"));
    const cols = db.query("PRAGMA table_info(tasks)").all() as { name: string; notnull: number; dflt_value: unknown }[];
    const requires = cols.find((c) => c.name === "requires");
    expect(requires).toBeDefined();
    expect(requires!.notnull).toBe(0);
    expect(requires!.dflt_value).toBeNull();
    expect(db.query("SELECT requires FROM tasks WHERE id = 't1'").get()).toEqual({ requires: null });
  });
});
