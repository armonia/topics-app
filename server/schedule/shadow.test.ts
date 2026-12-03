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

const MIGRATIONS = join(import.meta.dir, "../db/migrations");
const FILES = ["20261014225051-scheduled-cards.sql", "20261121105631-scheduled-jobs.sql", "20261126180000-scheduled-delivery-guards.sql", "20261128222054-scheduled-jobs-next-run-zone.sql", "20261129120000-scheduled-jobs-shadow.sql"];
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
    // a job that is not Topics' still goes through, and the list shows each id once
    expect((await send("PATCH", "/api/cron/jobs/theirs", { enabled: true })).status).toBe(200);
    const listed = (await (await send("GET", "/api/cron/jobs")).json()) as { jobs: { id: string }[] };
    expect(listed.jobs.map((j) => j.id)).toEqual(["theirs"]);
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
