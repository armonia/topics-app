/**
 * Shadow mode and the coexistence rules (R32, R33): a shadow job writes `would_run`
 * and launches nothing; the old routes refuse an id that lives in Topics.
 *
 * @covers SCHED-01
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createScheduleEngine, type ActionExecutor, type StartResult } from "./engine";
import { createJobsService } from "./jobs-service";
import { listWouldRun } from "./shadow";
import { createCronRouter } from "../routes/cron";
import { createAgentConfigRouter, type Paths } from "../routes/agent-config";
import { freshDb, PID } from "../services/tasks-test-db";
import { jobsInput } from "../routes/system-health";
import { jobsWithoutProof } from "../services/topics-check-daily";

const MIGRATIONS = join(import.meta.dir, "../db/migrations");
const FILES = ["20261014225051-scheduled-cards.sql", "20261121105631-scheduled-jobs.sql", "20261126180000-scheduled-delivery-guards.sql", "20261128222054-scheduled-jobs-next-run-zone.sql", "20261129120000-scheduled-jobs-shadow.sql", "20261202010151-scheduled-job-handovers.sql", "20261224000304-scheduled-job-unsigned-start.sql", "20261224163314-scheduled-job-switched-off-by.sql", "20261228130000-automation-workflows.sql"];
const COMMAND = { kind: "command", argv: ["echo"], stdin: null, cwd: "/tmp", env: {}, timeoutSec: 60 };

let db: Database;
let clock: Date;
let launched: string[];

const executor: ActionExecutor = {
  atomic: false,
  start(_job, run): StartResult { launched.push(run.occurrenceKey); return { status: "running", processRef: "p" }; },
};

function addJob(id: string, shadow: 0 | 1, schedule: unknown = { kind: "every", minutes: 10 }) {
  db.prepare(`INSERT INTO scheduled_jobs (id, name, project_id, schedule_json, action_json, enabled, next_run_at, created_at, updated_at, shadow)
    VALUES (?, ?, ?, ?, ?, 1, '2026-01-01T00:10:00.000Z', 'x', 'x', ?)`).run(id, id, PID, JSON.stringify(schedule), JSON.stringify(COMMAND), shadow);
}

beforeEach(() => {
  db = freshDb();
  for (const file of FILES) db.run(readFileSync(join(MIGRATIONS, file), "utf8"));
  clock = new Date("2026-01-01T00:00:00.000Z");
  launched = [];
});

describe("shadow mode", () => {
  test("a shadow job writes would_run for each occurrence and launches nothing", () => {
    const engine = createScheduleEngine(db, { executors: { command: executor }, now: () => clock });
    addJob("shadowed", 1);
    addJob("real", 0);
    clock = new Date("2026-01-01T00:35:00.000Z");
    engine.tick();
    expect(listWouldRun(db, "shadowed").map((r) => r.status)).toEqual(["would_run", "would_run", "would_run"]);
    expect((db.query("SELECT COUNT(*) AS n FROM scheduled_job_runs WHERE job_id = 'shadowed'").get() as { n: number }).n).toBe(0);
    // the real job on the same tick did launch, so the executor is wired
    expect(launched).toHaveLength(1);
    expect((db.query("SELECT next_run_at FROM scheduled_jobs WHERE id = 'shadowed'").get() as { next_run_at: string }).next_run_at).toBe("2026-01-01T00:40:00.000Z");
  });

  test("a second tick does not write the same occurrence twice", () => {
    const engine = createScheduleEngine(db, { executors: { command: executor }, now: () => clock });
    addJob("s", 1);
    clock = new Date("2026-01-01T00:12:00.000Z");
    engine.tick();
    engine.tick();
    expect(listWouldRun(db, "s")).toHaveLength(1);
    expect(launched).toEqual([]);
  });

  test("run now on a shadow job is refused and launches nothing", () => {
    const engine = createScheduleEngine(db, { executors: { command: executor }, now: () => clock });
    addJob("s", 1);
    expect(engine.runNow("s")).toBeNull();
    const service = createJobsService(db, { engine, projectPath: () => "/tmp", now: () => clock } as never);
    expect(() => service.runNow("s")).toThrow(/shadow/);
    expect(launched).toEqual([]);
  });

  test("the history of a shadow job lists its would_run rows", () => {
    const engine = createScheduleEngine(db, { executors: { command: executor }, now: () => clock });
    const service = createJobsService(db, { engine, projectPath: () => "/tmp", now: () => clock } as never);
    addJob("s", 1);
    clock = new Date("2026-01-01T00:12:00.000Z");
    engine.tick();
    expect(service.runs("s").map((r) => r.status)).toEqual(["would_run"]);
    expect(service.get("s").shadow).toBe(true);
  });
});

describe("old routes refuse an id that lives in Topics", () => {
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  function matchRoute(pathname: string, pattern: string): Record<string, string> | null {
    const p = pattern.split("/"), a = pathname.split("/");
    if (p.length !== a.length) return null;
    const params: Record<string, string> = {};
    for (let i = 0; i < p.length; i++) {
      if (p[i]!.startsWith(":")) params[p[i]!.slice(1)] = decodeURIComponent(a[i]!);
      else if (p[i] !== a[i]) return null;
    }
    return params;
  }

  test("the bridge routes answer 409 with where the job is, and never call the old scheduler", async () => {
    addJob("mine", 0);
    const calls: string[][] = [];
    const list = JSON.stringify({ jobs: [{ id: "mine", name: "mine" }, { id: "theirs", name: "theirs" }] });
    const router = createCronRouter({ readJSON: (r: Request) => r.json(), json, matchRoute, broadcastToAll: () => {}, db } as never,
      async (args) => { calls.push(args); return { ok: true, stdout: list }; });
    const send = async (method: string, path: string, body?: unknown) => {
      const url = new URL(`http://x${path}`);
      return (await router(new Request(url, body === undefined ? { method } : { method, body: JSON.stringify(body) }), url, url.pathname, method))!;
    };
    for (const [method, path, body] of [["PATCH", "/api/cron/jobs/mine", { enabled: true }], ["POST", "/api/cron/jobs/mine/run"], ["DELETE", "/api/cron/jobs/mine"]] as const) {
      const res = await send(method, path, body);
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toContain("/api/scheduled-jobs/mine");
    }
    expect(calls).toEqual([]);
    // AUTO-06: the Jarvis copy can always be switched off, and the list carries it with its state.
    expect((await send("PATCH", "/api/cron/jobs/mine", { enabled: false })).status).toBe(200);
    expect((await send("PATCH", "/api/cron/jobs/theirs", { enabled: true })).status).toBe(200);
    const listed = (await (await send("GET", "/api/cron/jobs")).json()) as { jobs: { id: string; enabled: boolean }[] };
    expect(listed.jobs.map((j) => [j.id, j.enabled])).toEqual([["mine", true], ["theirs", true]]);
  });

  test("a copy that is off in Topics leaves the old routes to run Jarvis's job (AUTO-06)", async () => {
    addJob("mine", 0);
    db.run("UPDATE scheduled_jobs SET enabled = 0 WHERE id = 'mine'");
    const calls: string[][] = [];
    const router = createCronRouter({ readJSON: (r: Request) => r.json(), json, matchRoute, broadcastToAll: () => {}, db } as never,
      async (args) => { calls.push(args); return { ok: true, stdout: args[0] === "list" ? '{"jobs":[{"id":"mine"}]}' : '{"ok":true}' }; });
    for (const [method, path, body] of [["PATCH", "/api/cron/jobs/mine", { enabled: true }], ["POST", "/api/cron/jobs/mine/run"], ["DELETE", "/api/cron/jobs/mine"]] as const) {
      const url = new URL(`http://x${path}`);
      const res = (await router(new Request(url, body === undefined ? { method } : { method, body: JSON.stringify(body) }), url, url.pathname, method))!;
      expect(res.status).toBe(200);
    }
    expect(calls.filter((args) => args[0] !== "list").map((args) => args[0])).toEqual(["enable", "run", "rm"]);
  });

  test("the job write of agent-config refuses it too", async () => {
    addJob("mine", 0);
    const router = createAgentConfigRouter({ json, db } as never, () => ({ home: "/nonexistent" }) as unknown as Paths);
    const url = new URL("http://x/api/agent-config/job");
    const res = (await router(new Request(url, { method: "POST", body: JSON.stringify({ id: "mine", paused: false }) }), url, url.pathname, "POST"))!;
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain("/api/scheduled-jobs/mine");
  });
});

describe("a trial job does not own its id (R33)", () => {
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  const matchRoute = (pathname: string, pattern: string): Record<string, string> | null => {
    const p = pattern.split("/"), a = pathname.split("/");
    if (p.length !== a.length) return null;
    const params: Record<string, string> = {};
    for (let i = 0; i < p.length; i++) {
      if (p[i]!.startsWith(":")) params[p[i]!.slice(1)] = decodeURIComponent(a[i]!);
      else if (p[i] !== a[i]) return null;
    }
    return params;
  };

  test("the old routes still manage a shadow id and the list keeps it", async () => {
    addJob("trial", 1);
    const calls: string[][] = [];
    const list = JSON.stringify({ jobs: [{ id: "trial", name: "trial" }] });
    const router = createCronRouter({ readJSON: (r: Request) => r.json(), json, matchRoute, broadcastToAll: () => {}, db } as never,
      async (args) => { calls.push(args); return { ok: true, stdout: list }; });
    const send = async (method: string, path: string, body?: unknown) => {
      const url = new URL(`http://x${path}`);
      return (await router(new Request(url, body === undefined ? { method } : { method, body: JSON.stringify(body) }), url, url.pathname, method))!;
    };
    expect((await send("PATCH", "/api/cron/jobs/trial", { enabled: true })).status).toBe(200);
    for (const [method, path] of [["POST", "/api/cron/jobs/trial/run"], ["DELETE", "/api/cron/jobs/trial"]] as const) {
      const res = await send(method, path);
      expect(JSON.stringify(await res.json())).not.toContain("/api/scheduled-jobs/trial");
    }
    const listed = (await (await send("GET", "/api/cron/jobs")).json()) as { jobs: { id: string }[] };
    expect(listed.jobs.map((j) => j.id)).toEqual(["trial"]);
    expect(calls.length).toBeGreaterThan(0);
  });

  test("agent-config job write does not answer 409 for a shadow id", async () => {
    addJob("trial", 1);
    const router = createAgentConfigRouter({ json, db } as never, () => ({ home: "/nonexistent" }) as unknown as Paths);
    const url = new URL("http://x/api/agent-config/job");
    const res = (await router(new Request(url, { method: "POST", body: JSON.stringify({ id: "trial", paused: false }) }), url, url.pathname, "POST"))!;
    expect(res.status).not.toBe(409);
  });

  test("health and the daily reading skip a shadow job", () => {
    addJob("trial", 1);
    db.prepare("UPDATE scheduled_jobs SET action_json = ? WHERE id = 'trial'").run(JSON.stringify({ kind: "agent", agentId: "gone" }));
    addJob("real", 0);
    db.prepare("UPDATE scheduled_jobs SET action_json = ? WHERE id = 'real'").run(JSON.stringify({ kind: "agent", agentId: "gone" }));
    expect(jobsInput(db as never).map((j) => j.id)).toEqual(["real"]);
    expect(jobsWithoutProof(db, []).items.map((j) => j.name)).toEqual(["real"]);
  });

  test("a deleted shadow id can be created again, a deleted real one cannot", () => {
    const service = createJobsService(db, { engine: createScheduleEngine(db, { executors: {}, now: () => clock }), now: () => clock } as never);
    const input = { name: "n", schedule: { kind: "every", minutes: 10 }, action: COMMAND, shadow: true, id: "again" };
    service.create(input as never);
    service.remove("again");
    expect(service.create(input as never).id).toBe("again");
    service.create({ ...input, id: "solid", shadow: false } as never);
    service.remove("solid");
    expect(() => service.create({ ...input, id: "solid", shadow: false } as never)).toThrow();
  });

  test("leaving shadow needs a handover reason", () => {
    const service = createJobsService(db, { engine: createScheduleEngine(db, { executors: {}, now: () => clock }), now: () => clock } as never);
    service.create({ name: "n", schedule: { kind: "every", minutes: 10 }, action: COMMAND, shadow: true, id: "x1" } as never);
    expect(() => service.update("x1", { shadow: false } as never)).toThrow();
    expect(service.update("x1", { shadow: false, handoverReason: "trial passed" } as never).shadow).toBe(false);
  });

  test("only a listed actor can leave shadow, and the handover is recorded", () => {
    const service = createJobsService(db, { engine: createScheduleEngine(db, { executors: {}, now: () => clock }), now: () => clock } as never);
    for (const id of ["h1", "h2"]) service.create({ name: id, schedule: { kind: "every", minutes: 10 }, action: COMMAND, shadow: true, id } as never);
    expect(() => service.update("h1", { shadow: false, handoverReason: "ok", handoverBy: "agent:abc" } as never)).toThrow(/Only/);
    expect(service.get("h1").shadow).toBe(true);
    service.update("h1", { shadow: false, handoverReason: "  trial passed  ", handoverBy: "cutover" } as never);
    service.update("h2", { shadow: false, handoverReason: "by hand" } as never);
    const rows = db.query("SELECT job_id, actor, reason FROM scheduled_job_handovers ORDER BY id").all();
    expect(rows).toEqual([{ job_id: "h1", actor: "cutover", reason: "trial passed" }, { job_id: "h2", actor: "user", reason: "by hand" }]);
  });

  test("history pruning drops old shadow runs", () => {
    const engine = createScheduleEngine(db, { executors: { command: executor }, now: () => clock });
    addJob("trial", 1);
    db.prepare("INSERT INTO scheduled_shadow_runs (id, job_id, occurrence_key, scheduled_for, created_at) VALUES ('old', 'trial', 'k', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z')").run();
    engine.tick();
    expect(db.query("SELECT 1 FROM scheduled_shadow_runs WHERE id = 'old'").get()).toBeNull();
  });
});
