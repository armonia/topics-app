/**
 * `/api/scheduled-jobs`: create, change, delete, run now, postpone, history,
 * the pause of the starts, and the two rules a failure of the old engine
 * taught: a recurring job never changes kind and is never archived by itself.
 *
 * @covers SCHED-04
 * @covers SCHED-12
 * @covers PERMPOL-03
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import type { Database } from "bun:sqlite";
import { createScheduledJobsRouter } from "./scheduled-jobs";
import { createJobsService } from "../schedule/jobs-service";
import { buildEngine, fakeRunner, migratedDb, runsOf } from "../schedule/command-test-support";
import { isGuestAllowedPath } from "../lib/grants";
import { deviceTimeZone } from "../lib/device-time-zone";
import type { AppContext } from "../types";
import { clearTestKey, enrollTestKey, INTERFACE_MARK, personRequest } from "../lib/person-signature-test-support";
import { setRootAnchorForTests } from "../lib/person-key-store";
import { PID } from "../services/tasks-test-db";
import { projectIdForPath } from "../../shared/board-base";
import type { KeyObject } from "node:crypto";

/** A real checkout standing for the one the server runs from. */
const LIVE = realpathSync(mkdtempSync(join(tmpdir(), "scheduled-live-")));
spawnSync("git", ["-C", LIVE, "init", "-q", "-b", "main"], { env: gitEnv() });
afterAll(() => rmSync(LIVE, { recursive: true }));

let db: Database;
let clock = { now: new Date("2026-01-01T08:50:00.000Z") };
let fake: ReturnType<typeof fakeRunner>;
let built: ReturnType<typeof buildEngine>;
let router: ReturnType<typeof createScheduledJobsRouter>;

beforeEach(() => {
  db = migratedDb();
  clock = { now: new Date("2026-01-01T08:50:00.000Z") };
  fake = fakeRunner();
  built = buildEngine(db, fake.runner, clock, LIVE);
  const jobs = createJobsService(db, {
    engine: built.engine, now: () => clock.now, projectPath: (id) => id === "proj" ? "/work/project" : null,
    knownChoices: { agents: () => ["known-agent"] },
  });
  const ctx = { json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } }) } as unknown as AppContext;
  router = createScheduledJobsRouter(ctx, jobs, {
    pauseStarts: () => built.engine.pauseStarts(), resumeStarts: () => built.engine.resumeStarts(),
    isPaused: () => built.engine.isPaused(), inFlight: () => built.engine.inFlight(),
  }, async () => ["known-model"]);
});

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; data: any }> {
  const url = new URL(`http://x${path}`);
  // The person's own interface: creating a job switched on is reserved to them (lib/person-signature.ts).
  const req = new Request(url, { method, headers: { "content-type": "application/json", ...INTERFACE_MARK }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const res = await router(req, url, url.pathname, method);
  if (!res) return { status: 404, data: null };
  return { status: res.status, data: await res.json() };
}

const COMMAND = { kind: "command", argv: ["echo", "hi"], cwd: "/work/dir" };
const DAILY = { kind: "cron", expr: "0 9 * * *", tz: "UTC" };
const create = (extra: Record<string, unknown> = {}) => call("POST", "/api/scheduled-jobs", { name: "Daily", schedule: DAILY, action: COMMAND, ...extra });

describe("the fixed refusals hold when the command starts", () => {
  const push = ["git", "push", "--force"].join(" ");
  test.each([
    ["a rewriting push, word by word", { argv: push.split(" ") }],
    ["inside a shell's -c, behind a wrapper", { argv: ["/usr/bin/wrapper", "a title", "/bin/sh", "-lc", `echo go && ${push}`] }],
    ["fed to a shell on stdin", { argv: ["bash"], stdin: `${push}\n` }],
    ["a kill that matches too much", { argv: ["pkill", "node", "-f"] }],
    ["a branch move in the server's checkout", { argv: ["git", "switch", "other"], cwd: LIVE }],
  ])("%s: the run fails to start", async (_name, patch) => {
    const { data } = await create({ id: "banned", action: { ...COMMAND, ...patch } });
    await call("POST", `/api/scheduled-jobs/${data.id}/run`);
    built.engine.tick();
    expect(fake.started).toEqual([]);
    expect(runsOf(db, "banned")[0]).toMatchObject({ status: "failed_to_start", reason: expect.stringContaining("fixed rule") });
  });

  test("ordinary work starts", async () => {
    const { data } = await create({ id: "fine", action: { ...COMMAND, argv: ["/bin/sh", "-c", "echo hi | sort"] } });
    await call("POST", `/api/scheduled-jobs/${data.id}/run`);
    built.engine.tick();
    expect(fake.started).toHaveLength(1);
  });
});

describe("create", () => {
  test("behind the root anchor with no key registered, the app's job is saved, switched on as asked", async () => {
    setRootAnchorForTests("/nonexistent/person-key.pub");
    try {
      const { status, data } = await create();
      expect([status, data.enabled]).toEqual([201, true]);
    } finally { setRootAnchorForTests(undefined); }
  });

  test("with no key and a signature demanded all the same, the app's job is saved and waits for the person", async () => {
    const before = process.env.TOPICS_REQUIRE_PERSON_SIGNATURE;
    process.env.TOPICS_REQUIRE_PERSON_SIGNATURE = "1";
    try {
      const { status, data } = await create();
      expect([status, data.enabled, data.waitsForSwitchOn]).toEqual([201, false, true]);
    } finally {
      if (before === undefined) delete process.env.TOPICS_REQUIRE_PERSON_SIGNATURE; else process.env.TOPICS_REQUIRE_PERSON_SIGNATURE = before;
    }
  });

  test("writes the time limit and the zone on the job, and computes the next run", async () => {
    const { status, data } = await create();
    expect(status).toBe(201);
    expect(data.action.timeoutSec).toBe(3600);
    expect(data.schedule).toEqual(DAILY);
    expect(data.nextRunAt).toBe("2026-01-01T09:00:00.000Z");
    expect(data.enabled).toBe(true);
  });

  test("a `local` cron saves the zone its first occurrence was calculated in, a fixed one saves none", async () => {
    const zoneOf = (id: string) => (db.query("SELECT next_run_zone FROM scheduled_jobs WHERE id = ?").get(id) as { next_run_zone: string | null }).next_run_zone;
    const local = (await create({ schedule: { kind: "cron", expr: "0 9 * * *", tz: "local" } })).data;
    expect(zoneOf(local.id)).toBe(deviceTimeZone());
    const fixed = (await create()).data;
    expect(zoneOf(fixed.id)).toBeNull();
    // A postponed occurrence is an absolute instant: the zone saved with it is the one of that moment.
    await call("POST", `/api/scheduled-jobs/${local.id}/postpone`, { minutes: 30 });
    expect(zoneOf(local.id)).toBe(deviceTimeZone());
  });

  test("takes an id and an initial state when they are given", async () => {
    const { status, data } = await create({ id: "imported:1", enabled: false });
    expect(status).toBe(201);
    expect(data).toMatchObject({ id: "imported:1", enabled: false, nextRunAt: null });
    expect((await create({ id: "imported:1" })).status).toBe(409);
    expect((await create({ id: "bad id!" })).status).toBe(400);
  });

  test("refuses what cannot run", async () => {
    expect((await create({ action: { kind: "command", argv: [] } })).status).toBe(400);
    expect((await create({ action: { ...COMMAND, timeoutSec: 0 } })).status).toBe(400);
    expect((await create({ action: { kind: "command", argv: ["true"] } })).status).toBe(400); // no directory, no project
    expect((await create({ projectId: "nope" })).status).toBe(400);
    expect((await create({ schedule: { kind: "at", at: "2025-01-01T00:00:00.000Z" } })).status).toBe(400);
    expect((await create({ schedule: { kind: "cron", expr: "61 * * * *", tz: "UTC" } })).status).toBe(400);
    expect((await create({ name: "  " })).status).toBe(400);
  });

  test("a job with a project and no cwd is accepted", async () => {
    expect((await create({ projectId: "proj", action: { kind: "command", argv: ["true"] } })).status).toBe(201);
  });
});

describe("list, change, delete", () => {
  test("lists the jobs with the state of the starts", async () => {
    await create();
    const { data } = await call("GET", "/api/scheduled-jobs");
    expect(data.jobs).toHaveLength(1);
    expect(data).toMatchObject({ startsPaused: false, inFlight: 0 });
  });

  test("a change keeps the kind of the job and of its action", async () => {
    const { data: job } = await create();
    const renamed = await call("PATCH", `/api/scheduled-jobs/${job.id}`, { name: "Renamed", schedule: { kind: "cron", expr: "30 9 * * *", tz: "UTC" } });
    expect(renamed.data).toMatchObject({ name: "Renamed", nextRunAt: "2026-01-01T09:30:00.000Z" });
    expect((await call("PATCH", `/api/scheduled-jobs/${job.id}`, { schedule: { kind: "at", at: "2026-02-01T00:00:00.000Z" } })).status).toBe(400);
    expect((await call("PATCH", `/api/scheduled-jobs/${job.id}`, { action: { kind: "agent" } })).status).toBe(400);
    expect((await call("GET", `/api/scheduled-jobs/${job.id}`)).data.schedule.kind).toBe("cron");
  });

  test("deleting stops the run in flight (cancelled), keeps the history, and the job leaves the list", async () => {
    const { data: job } = await create({ schedule: { kind: "every", minutes: 10 } });
    clock.now = new Date("2026-01-01T09:00:00.000Z");
    built.engine.tick();
    expect(runsOf(db, job.id)[0].status).toBe("running");
    expect((await call("DELETE", `/api/scheduled-jobs/${job.id}`)).status).toBe(200);
    expect(fake.log).toEqual(["stop:proc-1"]);
    expect(runsOf(db, job.id)[0].status).toBe("cancelled");
    expect((await call("GET", "/api/scheduled-jobs")).data.jobs).toEqual([]);
    expect((await call("GET", `/api/scheduled-jobs/${job.id}`)).status).toBe(404);
    expect((await call("GET", `/api/scheduled-jobs/${job.id}/runs`)).data.runs).toHaveLength(1);
  });
});

describe("run now and history", () => {
  test("run now starts the command at once and does not move the next occurrence", async () => {
    const { data: job } = await create();
    const run = await call("POST", `/api/scheduled-jobs/${job.id}/run`);
    expect(run.status).toBe(202);
    expect(run.data.status).toBe("running");
    expect(run.data.occurrenceKey.startsWith("manual:")).toBe(true);
    expect((await call("GET", `/api/scheduled-jobs/${job.id}`)).data.nextRunAt).toBe("2026-01-01T09:00:00.000Z");
    fake.processes.get("proc-1")!.stdout = "the output";
    built.action.ended({ processId: "proc-1", runId: run.data.id, exitCode: 0, stopped: false, timedOut: false });
    const { data } = await call("GET", `/api/scheduled-jobs/${job.id}/runs`);
    expect(data.runs[0]).toMatchObject({ status: "ok", exitCode: 0, stdout: "the output" });
  });

  test("the run says what happened to its delivery, in the history and on the job", async () => {
    const { data: job } = await create();
    const run = await call("POST", `/api/scheduled-jobs/${job.id}/run`);
    built.action.ended({ processId: "proc-1", runId: run.data.id, exitCode: 0, stopped: false, timedOut: false });
    expect((await call("GET", `/api/scheduled-jobs/${job.id}/runs`)).data.runs[0].delivery).toBeNull();
    db.prepare("INSERT INTO deliveries (key, kind, state, attempts, detail, created_at, updated_at) VALUES (?, 'run', 'not_delivered', 0, 'No adapter is configured.', 'x', 'x')").run(run.data.id);
    const history = (await call("GET", `/api/scheduled-jobs/${job.id}/runs`)).data.runs[0];
    expect(history.delivery).toEqual({ state: "not_delivered", detail: "No adapter is configured." });
    expect((await call("GET", `/api/scheduled-jobs/${job.id}`)).data.lastRun.delivery).toEqual({ state: "not_delivered", detail: "No adapter is configured." });
  });
});

describe("a recurring job stays what it is", () => {
  test("a postponed occurrence leaves the job recurring, with the same times", async () => {
    const { data: job } = await create();
    const postponed = await call("POST", `/api/scheduled-jobs/${job.id}/postpone`, { minutes: 30 });
    expect(postponed.status).toBe(200);
    expect(postponed.data).toMatchObject({ enabled: true, nextRunAt: "2026-01-01T09:30:00.000Z", schedule: DAILY });
    clock.now = new Date("2026-01-01T09:31:00.000Z");
    built.engine.tick();
    expect(runsOf(db, job.id).map(run => run.status)).toEqual(["running"]);
    const after = (await call("GET", `/api/scheduled-jobs/${job.id}`)).data;
    expect(after).toMatchObject({ enabled: true, schedule: DAILY, nextRunAt: "2026-01-02T09:00:00.000Z" });
    const row = db.query("SELECT deleted_at FROM scheduled_jobs WHERE id = ?").get(job.id) as { deleted_at: string | null };
    expect(row.deleted_at).toBeNull();
  });

  test("an occurrence cannot be moved earlier, into the past, or past the one after it", async () => {
    const { data: job } = await create();
    expect((await call("POST", `/api/scheduled-jobs/${job.id}/postpone`, { until: "2026-01-01T08:55:00.000Z" })).status).toBe(400);
    expect((await call("POST", `/api/scheduled-jobs/${job.id}/postpone`, { minutes: 60 * 25 })).status).toBe(400);
    expect((await call("POST", `/api/scheduled-jobs/${job.id}/postpone`, {})).status).toBe(400);
  });

  test("a one-time job postponed stays one-time at the new time", async () => {
    const { data: job } = await create({ schedule: { kind: "at", at: "2026-01-01T10:00:00.000Z" } });
    const { data } = await call("POST", `/api/scheduled-jobs/${job.id}/postpone`, { minutes: 15 });
    expect(data.schedule).toEqual({ kind: "at", at: "2026-01-01T10:15:00.000Z" });
    expect(data.nextRunAt).toBe("2026-01-01T10:15:00.000Z");
  });

  test("nothing in the API archives a job but an explicit delete: after a failed run the job is still enabled and recurring", async () => {
    const { data: job } = await create({ schedule: { kind: "every", minutes: 10 } });
    clock.now = new Date("2026-01-01T09:00:00.000Z");
    built.engine.tick();
    built.action.ended({ processId: "proc-1", runId: runsOf(db, job.id)[0].id, exitCode: 1, stopped: false, timedOut: false });
    const after = (await call("GET", `/api/scheduled-jobs/${job.id}`)).data;
    expect(after).toMatchObject({ enabled: true, schedule: { kind: "every", minutes: 10 } });
    expect(after.nextRunAt).not.toBeNull();
  });
});

describe("pause and resume of the starts (R28)", () => {
  test("while paused no run starts; after the resume the due job goes", async () => {
    await create({ schedule: { kind: "every", minutes: 10 } });
    expect((await call("POST", "/api/scheduled-jobs/starts/pause")).data.startsPaused).toBe(true);
    clock.now = new Date("2026-01-01T09:00:00.000Z");
    built.engine.tick();
    expect(fake.started).toHaveLength(0);
    expect((await call("POST", "/api/scheduled-jobs/starts/resume")).data.startsPaused).toBe(false);
    built.engine.tick();
    expect(fake.started).toHaveLength(1);
    expect((await call("GET", "/api/scheduled-jobs")).data.inFlight).toBe(1);
  });
});

describe("guests", () => {
  test("the path is not on the guest allowlist: the gate answers 403 before any router", () => {
    expect(isGuestAllowedPath("/api/scheduled-jobs")).toBe(false);
    expect(isGuestAllowedPath("/api/scheduled-jobs/abc/run")).toBe(false);
  });
});

describe("an agent job's agent and model", () => {
  const agentJob = (extra: Record<string, unknown>) => create({ action: { kind: "agent", prompt: "Do it.", ...extra } });

  test("a known agent and model are kept on the job", async () => {
    const { status, data } = await agentJob({ agentId: "known-agent", model: "known-model" });
    expect(status).toBe(201);
    expect(data.action).toMatchObject({ agentId: "known-agent", model: "known-model" });
  });

  test("none given = none stored, as before", async () => {
    const { data } = await agentJob({});
    expect(data.action.agentId).toBeUndefined();
    expect(data.action.model).toBeUndefined();
  });

  test("an unknown agent is a 400 that names it", async () => {
    const { status, data } = await agentJob({ agentId: "ghost" });
    expect(status).toBe(400);
    expect(data.error).toContain("ghost");
  });

  test("an unknown model is a 400 that names it, on create and on change", async () => {
    const bad = await agentJob({ model: "no-such-model" });
    expect(bad.status).toBe(400);
    expect(bad.data.error).toContain("no-such-model");
    const good = (await agentJob({})).data;
    const patched = await call("PATCH", `/api/scheduled-jobs/${good.id}`, { action: { kind: "agent", prompt: "Do it.", model: "no-such-model" } });
    expect(patched.status).toBe(400);
  });

  test("a job that keeps its chat cannot change agent; a fresh one can", async () => {
    const kept = (await agentJob({ chatMode: "keep", agentId: "known-agent" })).data;
    const refused = await call("PATCH", `/api/scheduled-jobs/${kept.id}`, { action: { kind: "agent", prompt: "Do it.", chatMode: "keep" } });
    expect(refused.status).toBe(400);
    const fresh = (await agentJob({ agentId: "known-agent" })).data;
    const moved = await call("PATCH", `/api/scheduled-jobs/${fresh.id}`, { action: { kind: "agent", prompt: "Do it." } });
    expect(moved.status).toBe(200);
  });
});

describe("SCHED-12: converting an agent job into a card is the person's, on a board they name", () => {
  const AGENT = { kind: "agent", prompt: "Summarise the week", chatMode: "fresh", model: "model-x" };
  let key: KeyObject;
  let personRouter: ReturnType<typeof createScheduledJobsRouter>;

  beforeEach(async () => {
    key = (await enrollTestKey()).privateKey;
    db.query("INSERT INTO projects (id, path) VALUES (?, '/work/board')").run(PID);
    db.query(`INSERT INTO scheduled_jobs (id, name, schedule_json, action_json, deliver_json, policy_json, enabled, created_at, updated_at)
      VALUES ('j1', 'Weekly report', ?, ?, '{"to":"owner"}', '{}', 1, 'x', 'x')`).run(JSON.stringify(DAILY), JSON.stringify(AGENT));
    const jobs = createJobsService(db, { engine: built.engine, now: () => clock.now, projectPath: () => null, knownChoices: { agents: () => [] } });
    personRouter = createScheduledJobsRouter({ db, json: (data: unknown, status = 200) => Response.json(data, { status }) } as unknown as AppContext, jobs, {
      pauseStarts() {}, resumeStarts() {}, isPaused: () => false, inFlight: () => 0,
    });
  });
  afterEach(() => clearTestKey());

  const convert = async (input: Record<string, unknown>, opts: { signed?: boolean; headers?: Record<string, string> } = {}) => {
    const at = new URL("http://topics.test/api/scheduled-jobs/j1");
    const seen = ((await (await personRouter(new Request(at), at, at.pathname, "GET"))!.json()) as { contentDigest: string }).contentDigest;
    const body = { ...input, seen };
    const req = await personRequest("POST", "/api/scheduled-jobs/j1/convert-to-card", { body, headers: opts.headers ?? INTERFACE_MARK, ...(opts.signed ? { key } : {}) });
    const url = new URL(req.url);
    const res = (await personRouter(req, url, url.pathname, "POST"))!;
    return { status: res.status, data: await res.json() as any };
  };
  const stored = () => db.query("SELECT action_json, project_id FROM scheduled_jobs WHERE id = 'j1'").get() as { action_json: string; project_id: string | null };

  test("an agent, or the interface mark without the app's signature, gets a 403 and the job stays as it was", async () => {
    const before = stored();
    const agent = await convert({ projectId: PID }, { signed: true, headers: { ...INTERFACE_MARK, "x-daemon-token": "d".repeat(64) } });
    expect(agent.status).toBe(403);
    expect(agent.data.code).toBe("person_only");
    expect((await convert({ projectId: PID })).status).toBe(403);
    expect(stored()).toEqual(before);
  });

  test("the verified person naming an existing board gets 200 and the job is a card job on it", async () => {
    const { status, data } = await convert({ projectId: PID }, { signed: true });
    expect(status).toBe(200);
    expect(data.action).toMatchObject({ kind: "card", prompt: "Summarise the week", model: "model-x", text: "Weekly report" });
    expect(data.projectId).toBe(PID);
    expect(JSON.parse(stored().action_json).kind).toBe("card");
  });

  test("the board id the picker sends (the hash of the project path) names a registered project", async () => {
    db.query("INSERT INTO projects (id, path) VALUES ('uuid-row', '/work/hashed')").run();
    const boardId = projectIdForPath("/work/hashed");
    const { status, data } = await convert({ projectId: boardId }, { signed: true });
    expect(status).toBe(200);
    expect(data.projectId).toBe(boardId);
  });

  test("the verified person naming no board, or not a string, gets 400 and the job stays an agent job", async () => {
    const missing = await convert({}, { signed: true });
    expect(missing.status).toBe(400);
    expect(missing.data.error).toContain("destination board");
    expect((await convert({ projectId: 42 }, { signed: true })).status).toBe(400);
    expect(stored()).toEqual({ action_json: JSON.stringify(AGENT), project_id: null });
  });
});

describe("the list a page reads every few seconds", () => {
  const read = async (tag?: string) => {
    const url = new URL("http://x/api/scheduled-jobs");
    return (await router(new Request(url, { headers: tag ? { "If-None-Match": tag } : {} }), url, url.pathname, "GET"))!;
  };

  test("a list that did not change is answered with no body, a changed one whole", async () => {
    const { data } = await create();
    const first = await read();
    const tag = first.headers.get("ETag")!;
    expect(first.status).toBe(200);
    expect((await read(tag)).status).toBe(304);
    await call("PATCH", `/api/scheduled-jobs/${data.id}`, { name: "Renamed" });
    const after = await read(tag);
    expect(after.status).toBe(200);
    expect((await after.json()).jobs[0].name).toBe("Renamed");
  });

  test("the rounds of a day travel one entry per outcome and quarter of an hour, with how many they are", async () => {
    const { data } = await create();
    const add = (id: string, at: string, status: string) =>
      db.run("INSERT INTO scheduled_job_runs (id, job_id, occurrence_key, scheduled_for, status, started_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [id, data.id, id, at, status, at, at]);
    for (let minute = 0; minute < 14; minute++) add(`a${minute}`, `2026-01-01T08:${String(minute + 15).padStart(2, "0")}:00.000Z`, "ok");
    add("bad", "2026-01-01T08:20:30.000Z", "error");
    add("alone", "2026-01-01T07:05:00.000Z", "ok");
    const { jobs } = await (await read()).json();
    expect(jobs[0].day).toEqual([
      { at: Date.parse("2026-01-01T08:28:00.000Z"), outcome: "ok", n: 14 },
      { at: Date.parse("2026-01-01T08:20:30.000Z"), outcome: "error" },
      { at: Date.parse("2026-01-01T07:05:00.000Z"), outcome: "ok" },
    ]);
  });
});
