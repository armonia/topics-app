/**
 * A job made without the person (rule R26): with `ask` (the default) it is born
 * in pause, waits for them and they are told; with `auto` it starts as asked.
 * Not a security fence, a speed bump.
 *
 * @covers SCHED-08
 * @covers PERSON-SIG-16
 * @covers PERMPOL-08
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createJobsService } from "../jobs-service";
import { judgeUnsignedStart } from "../unsigned-start";
import { buildEngine, fakeRunner, migratedDb } from "../command-test-support";

let db: Database;
let told: string[];
let mode: "ask" | "auto";
let jobs: ReturnType<typeof createJobsService>;

beforeEach(() => {
  db = migratedDb();
  told = [];
  mode = "ask";
  const clock = { now: new Date("2026-01-01T08:50:00.000Z") };
  const built = buildEngine(db, fakeRunner().runner, clock);
  jobs = createJobsService(db, { engine: built.engine, now: () => clock.now, projectPath: () => null, agentJobMode: () => mode, onPausedByAgent: (job) => told.push(job.id) });
});

const base = { name: "Report", schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" }, action: { kind: "command", argv: ["echo", "hi"], cwd: "/work/dir" } };

const waiting = (id: string) => (db.query("SELECT awaiting_owner FROM scheduled_jobs WHERE id = ?").get(id) as { awaiting_owner: number }).awaiting_owner;

describe("agent-made jobs", () => {
  test("with ask, every job an agent creates is born paused and the person is told", () => {
    const job = jobs.create({ ...base, createdBy: "agent:s1" });
    expect(job.enabled).toBe(false);
    expect(job.nextRunAt).toBeNull();
    expect(told).toEqual([job.id]);
  });

  test("with auto, an agent's judged job starts by itself, with a delivery too, and one nobody judged waits", async () => {
    mode = "auto";
    const start = await judgeUnsignedStart(db, jobs.startWithoutPerson(base)!, null, { reviewAsk: async () => "ALLOW\nnormal work" });
    for (const deliver of [undefined, { to: "owner" }]) {
      const job = jobs.create({ ...base, createdBy: "agent:s1", deliver }, { signed: false, start });
      expect(job.enabled).toBe(true);
      expect(job.nextRunAt).toBe("2026-01-01T09:00:00.000Z");
      expect(waiting(job.id)).toBe(0);
    }
    expect(told).toHaveLength(0);
    for (const caller of [{ signed: false }, { signed: false, start: { ...start, digest: "of another command" } }]) {
      expect(jobs.create({ ...base, createdBy: "agent:s1" }, caller).enabled).toBe(false);
    }
    expect(told).toHaveLength(2);
  });

  test("with ask, an unsigned job waits and the person is told, whatever name it declares", () => {
    const job = jobs.create({ ...base, createdBy: "jarvis-channels" }, { signed: false });
    expect(job.enabled).toBe(false);
    expect(waiting(job.id)).toBe(1);
    expect(told).toEqual([job.id]);
  });

  test("a job asked off is off in both modes and waits for nobody", () => {
    for (const next of ["ask", "auto"] as const) {
      mode = next;
      const job = jobs.create({ ...base, createdBy: "jarvis-channels", enabled: false }, { signed: false });
      expect(job.enabled).toBe(false);
      expect(waiting(job.id)).toBe(0);
    }
    expect(told).toHaveLength(0);
  });

  test("a job a person creates is not touched", () => {
    expect(jobs.create({ ...base, deliver: { to: "owner" } }).enabled).toBe(true);
    expect(told).toHaveLength(0);
  });
});
