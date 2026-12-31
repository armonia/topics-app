/**
 * The schedule area of the Rust crate against Bun's own code, on the same
 * inputs: the pure decisions, then the same steps on two identical databases.
 *
 *   cargo build --release --manifest-path native/server-metering/Cargo.toml
 *   bun test ./native/server-metering/parity_schedule.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, describe, expect, mock, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

mock.module("../../server/lib/person-signature", () => ({
  isVerifiedPerson: async (req: Request) => req.headers.get("x-test-verified") !== "0",
  personOnlyBody: (what: string) => ({ error: what }),
  isPersonForOwnSetting: async (req: Request) => req.headers.get("x-test-verified") !== "0",
  isPersonByInterface: () => false,
  carriesPersonSignature: () => false,
}));

// The driver's host names nobody: the same two authors on this side.
mock.module("../../server/lib/request-signer", () => ({
  resolveRequestSigner: (req: Request) => ({ author: req.headers.get("x-test-verified") !== "0" ? "user" : "agent:unknown" }),
}));

import { firstOccurrence, isRepeatedWallTime, nextCronOccurrence, nextOccurrence, validateSchedule, type JobSchedule } from "../../shared/schedule";
import { normalizeCommandAction } from "../../server/schedule/command-spec";
import { normalizeAgentAction } from "../../server/schedule/agent-action";
import { expandArgv } from "../../scripts/mail-adapters/lib/delivery-adapter";
import { textToSend } from "../../server/schedule/deliver/run-delivery";
import { isQuietNow, parseDeliverySettings } from "../../server/schedule/deliver/settings";
import { dueNow } from "../../server/digest/schedule";
import { normalizePreJobAwakeMinutes, nextDueInstant, pmsetDate, shouldHoldForJob, wakeInstantFor } from "../../server/services/power-schedule";
import { createCronRouter, jarvisChannelsCron, readJobList, type CronCli } from "../../server/routes/cron";
import RECORDED_JARVIS from "../../tests/fixtures/jarvis-cron-list.json";
import { listCronRuns, syncCronRuns } from "../../server/lib/cron-runs";
import { createScheduleEngine, type ActionExecutor } from "../../server/schedule/engine";
import { createCardAction } from "../../server/schedule/card-action";
import { createWorkflowAction, normalizeWorkflowAction } from "../../server/schedule/workflow";
import { createJobsService } from "../../server/schedule/jobs-service";
import { createScheduledCardsService } from "../../server/schedule/cards-service";
import { reportClosesItself } from "../../server/schedule/recurring-report";
import { createScheduledJobsRouter } from "../../server/routes/scheduled-jobs";
import { startDriver } from "./driver";

process.env.TZ = "UTC";
const driver = startDriver({ PATH: process.env.PATH, TZ: "UTC" });
const root = mkdtempSync(join(tmpdir(), "parity-schedule-"));
afterAll(() => { driver.stop(); rmSync(root, { recursive: true, force: true }); });

const rust = <T = any>(op: string, args: unknown) => driver.call<T>(`schedule.${op}`, args);
/** What both sides answer: a value, or the message of what was thrown. */
function bun(work: () => unknown): { value?: unknown; error?: string } {
  try { return { value: JSON.parse(JSON.stringify(work() ?? null)) }; } catch (error) { return { error: (error as Error).message }; }
}

const ZONES = ["UTC", "Europe/Rome", "America/New_York", "Asia/Kolkata", "Australia/Lord_Howe", "America/Santiago", "europe/rome", "+05:30", "Mars/Olympus"];
const INSTANTS = ["2026-01-01T00:00:00.000Z", "2026-03-28T23:00:00.000Z", "2026-03-29T00:59:00.000Z", "2026-10-25T00:00:00.000Z", "2026-10-25T00:30:00.000Z", "2026-10-25T01:10:00.000Z", "2026-04-04T14:00:00.000Z", "2026-12-31T23:59:30.000Z"];
const CRONS = [
  "0 9 * * *", "30 2 * * *", "*/15 1-3 * * *", "0 * * * *", "5 0 29 2 *", "0 0 1,15 * 1", "20 20 * * 1-5", "0 12 * * 7", "10/20 4 * * *", "0 0 31 4 *",
  "* * * *", "61 * * * *", "* 24 * * *", "a * * * *", "1//2 * * * *", "*/0 * * * *", "5-1 * * * *", ",1 * * * *", "1/x * * * *", "*/ * * * *", "  0   9  *  *  * ",
];

describe("when work runs", () => {
  test("cron occurrences, DST included", async () => {
    let compared = 0;
    for (const expr of CRONS) for (const tz of ZONES) for (const now of expr === CRONS[1] || expr === CRONS[2] ? INSTANTS : INSTANTS.slice(1, 4)) {
      const theirs = bun(() => nextCronOccurrence(expr, tz, new Date(now)));
      expect({ expr, tz, now, ...(await rust("cron", { expr, tz, now })) }).toEqual({ expr, tz, now, ...theirs });
      compared++;
    }
    expect(compared).toBeGreaterThan(500);
  }, 60_000);

  test("the repeated wall time", async () => {
    for (const tz of ["Europe/Rome", "Australia/Lord_Howe", "America/New_York"]) for (let m = 0; m < 240; m += 10) {
      for (const base of ["2026-10-25T00:00:00.000Z", "2026-11-01T05:00:00.000Z", "2026-04-04T14:00:00.000Z"]) {
        const now = new Date(Date.parse(base) + m * 60_000);
        expect(await rust("repeated", { tz, now: now.toISOString() })).toEqual(bun(() => isRepeatedWallTime(tz, now)));
      }
    }
  });

  test("validate, next and first", async () => {
    const now = "2026-05-05T05:05:05.005Z";
    const inputs: unknown[] = [
      null, 4, "x", [], {}, { kind: "weekly" }, { kind: "cron" }, { kind: "cron", expr: 3 }, { kind: "cron", expr: "0 9 * * *", tz: 5 }, { kind: "cron", expr: "0 9 * * *" },
      { kind: "cron", expr: " 0 9 * * * ", tz: " LOCAL " }, { kind: "cron", expr: "0 9 * * *", tz: "Nope" }, { kind: "cron", expr: "0 9 * * *", tz: "" }, { kind: "cron", expr: "bad", tz: "UTC" },
      { kind: "every" }, { kind: "every", minutes: 0 }, { kind: "every", minutes: 1.5 }, { kind: "every", minutes: "3" }, { kind: "every", minutes: 3 }, { kind: "every", minutes: 90 },
      { kind: "at" }, { kind: "at", at: "soon" }, { kind: "at", at: "2020-01-01T00:00:00Z" }, { kind: "at", at: "2027-01-01T10:00:00+02:00" }, { kind: "at", at: "2027-01-01T10:00" }, { kind: "at", at: "2027-01-01" }, { kind: "at", at: "2027-01-01T10:00:00.1234Z" },
    ];
    for (const schedule of inputs) for (const rejectPast of [false, true]) {
      const theirs = bun(() => validateSchedule(schedule, { now: new Date(now), rejectPast, resolveLocal: () => "UTC" }));
      expect({ schedule, ...(await rust("validate", { schedule, now, rejectPast, zone: "UTC" })) }).toEqual({ schedule, ...theirs });
      expect(await rust("validate", { schedule, now, rejectPast, requireZone: true, zone: "UTC" })).toEqual(bun(() => validateSchedule(schedule, { now: new Date(now), rejectPast, requireZone: true, resolveLocal: () => "UTC" })));
    }
    const schedules: JobSchedule[] = [{ kind: "cron", expr: "0 9 * * *", tz: "local" }, { kind: "every", minutes: 2 }, { kind: "every", minutes: 500 }, { kind: "at", at: "2027-01-01T00:00:00.000Z" }, { kind: "at", at: "2020-01-01T00:00:00.000Z" }];
    for (const schedule of schedules) {
      expect(await rust("next", { schedule, now, zone: "Europe/Rome" })).toEqual(bun(() => nextOccurrence(schedule, new Date(now), () => "Europe/Rome")));
      expect(await rust("first", { schedule, now, zone: "Europe/Rome" })).toEqual(bun(() => firstOccurrence(schedule, new Date(now), () => "Europe/Rome")));
    }
  });

  test("what a command and an agent job may say", async () => {
    const commands: unknown[] = [null, {}, { argv: [] }, { argv: "ls" }, { argv: ["  "] }, { argv: ["a", 1] }, { argv: ["a\0"] }, { argv: Array(257).fill("a") },
      { argv: ["ls"] }, { argv: ["ls"], timeoutSec: 0 }, { argv: ["ls"], timeoutSec: 1.5 }, { argv: ["ls"], timeoutSec: "9" }, { argv: ["ls"], timeoutSec: null },
      { argv: ["ls"], stdin: 1 }, { argv: ["ls"], stdin: "in" }, { argv: ["ls"], cwd: "rel" }, { argv: ["ls"], cwd: 2 }, { argv: ["ls"], cwd: "/srv" },
      { argv: ["ls"], env: { A_1: "x" } }, { argv: ["ls"], env: { "1A": "x" } }, { argv: ["ls"], env: { A: 1 } }, { argv: ["ls"], env: ["x"] }];
    for (const input of commands) expect({ input, ...(await rust("command_spec", { input })) }).toEqual({ input, ...bun(() => normalizeCommandAction(input)) });
    const agents: unknown[] = [null, {}, { prompt: "  " }, { prompt: "x".repeat(20_001) }, { prompt: " do " }, { prompt: "p", chatMode: "no" }, { prompt: "p", chatMode: null }, { prompt: "p", chatMode: "keep" },
      { prompt: "p", timeoutMs: 59_999 }, { prompt: "p", timeoutMs: "1" }, { prompt: "p", timeoutMs: 60_000 }, { prompt: "p", timeoutMs: null }, { prompt: "p", agentId: " " }, { prompt: "p", agentId: 3 }, { prompt: "p", agentId: "", model: " m " }, { prompt: "p", model: "m".repeat(201) }];
    for (const input of agents) expect({ input, ...(await rust("agent_spec", { input })) }).toEqual({ input, ...bun(() => normalizeAgentAction(input)) });
  });
});

describe("delivery, digest, power, the other scheduler", () => {
  const settings = [null, "", "{", "3", "{}", JSON.stringify({ adapter: { argv: ["send", "{chat}"], env: { A: "1", B: 2 } }, owner: { chat: "c", channel: 4 }, quietHours: { from: "22:00", to: "8:00", tz: "Europe/Rome" }, agentJobs: "auto", digest: { hours: [19, 9, 9, 25, 1.5], maxDecisions: 99, maxLines: 8, tz: "Nope" } }),
    JSON.stringify({ adapter: { argv: [" "] }, owner: null, quietHours: { from: "24:00", to: "08:00" }, digest: { hours: [] } }), JSON.stringify({ quietHours: { from: "09:00", to: "09:00" }, digest: { hours: [0], tz: "UTC" } }), JSON.stringify({ quietHours: { from: "12:00", to: "14:30" } })];

  test("the delivery setting and quiet hours", async () => {
    for (const raw of settings) for (const env of [null, "[\"/bin/alert\"]", "not json", "[1]"]) {
      expect(await rust("settings", { raw, env })).toEqual(JSON.parse(JSON.stringify(parseDeliverySettings(raw, { TOPICS_OWNER_ALERT_COMMAND: env ?? undefined }))));
    }
    for (const raw of settings) for (const now of INSTANTS) {
      expect(await rust("quiet", { raw, now, zone: "Asia/Kolkata" })).toEqual({ value: isQuietNow(parseDeliverySettings(raw, {}).quietHours && { tz: "Asia/Kolkata", ...Object.fromEntries(Object.entries(parseDeliverySettings(raw, {}).quietHours!).filter(([, v]) => v !== null)) } as any, new Date(now)) });
    }
  });

  test("the argv, the text of a run, labels of the list and the command line errors", async () => {
    const values = { channel: "c", chat: "-100", thread: "", title: "t {chat}", jobId: "j", runId: "r", key: "k" };
    for (const argv of [["send", "--thread", "{thread}", "{chat}"], ["send", "{thread}"], ["{chat}", "--t={title}", "-x", "{thread}", "{thread}"], ["send", "--a-{thread}", "{thread}", "{nope}"]]) {
      expect(await rust("argv", { argv, values })).toEqual(expandArgv(argv, values));
    }
    for (const status of ["ok", "error", "timeout"]) for (const stdout of [null, "", "  hi ", "NO_REPLY", "a\nNO_REPLY", "AUTOMATION_FAILED\nwhy", "AUTOMATION_FAILED", "x".repeat(5000)]) for (const previousOk of [true, false]) for (const exit of [null, 2]) {
      expect(await rust("text_to_send", { status, stdout, exit, name: "job", previousOk })).toEqual(textToSend({ status: status as any, stdout_tail: stdout, exit_code: exit }, "job", previousOk));
    }
    for (const stdout of ["x", "{}", "null", "{\"jobs\":{}}", JSON.stringify({ jobs: [null, {}, { id: "" }, { id: "a" }, { id: "b", name: "B", enabled: false, schedule: { kind: "x" }, state: { nextRunAtMs: 1_800_000_000_000, lastRunAtMs: "1", lastStatus: "ok" } }] }), JSON.stringify(RECORDED_JARVIS.cli), JSON.stringify({ jobs: [{ id: "a", source: 1, engineEnabled: "yes" }] })]) {
      expect(await rust("job_list", { stdout })).toEqual(readJobList(stdout));
    }
    for (const [code, stdout, stderr] of [[0, "out", ""], [1, "", "a\njob non trovato"], [1, "{\"reason\":\"not-found\"}", ""], [3, "", ""], [2, "o", "boom"]] as const) {
      const fake = join(root, `cli-${code}-${stdout.length}-${stderr.length}`);
      await Bun.write(fake, `#!/bin/sh\nprintf '%s' '${stdout}'\nprintf '%s' '${stderr}' >&2\nexit ${code}\n`);
      Bun.spawnSync(["chmod", "+x", fake]);
      expect(await rust("cli", { code, stdout, stderr })).toEqual(await jarvisChannelsCron(["list"], { bin: fake }) as any);
    }
  });

  test("the digest slot and the power decisions", async () => {
    const items = [{ key: "a", signature: "1" }, { key: "b", signature: "2" }];
    for (const now of ["2026-05-05T08:59:00.000Z", "2026-05-05T09:00:00.000Z", "2026-05-05T15:00:00.000Z", "2026-05-05T23:30:00.000Z"]) {
      for (const state of [null, { at: "2026-05-04T09:01:00.000Z", map: items }, { at: "2026-05-05T09:01:00.000Z", map: items }, { at: "2026-05-05T09:01:00.000Z", map: items.slice(1) }, { at: "2026-05-05T14:30:00.000Z", map: [] }]) {
        for (const tz of ["UTC", "Europe/Rome"]) {
          const theirs = dueNow(new Date(now), tz, [14, 9], null, state as any, items);
          expect(await rust("digest", { now, tz, hours: [14, 9], state, items, zone: "UTC" })).toEqual({ value: theirs });
        }
      }
    }
    for (const lead of [null, -1, 0, 0.5, 1, 5.9, 30, 90]) for (const next of [null, "2026-05-05T05:00:00.000Z", "2026-05-05T05:01:00.000Z", "2026-05-05T05:05:00.000Z", "2026-05-05T09:00:07.000Z"]) {
      const now = "2026-05-05T05:00:00.000Z";
      const due = next ? new Date(next) : null;
      expect(await rust("power", { now, next, lead, zone: "UTC" })).toEqual({
        lead: normalizePreJobAwakeMinutes(lead), hold: shouldHoldForJob(due, new Date(now), lead as number),
        wake: wakeInstantFor(due, new Date(now), lead as number)?.toISOString() ?? null, pmset: due ? pmsetDate(due) : null,
      });
    }
  });
});

// ── The same steps on two identical databases ───────────────────────────────

const MIGRATIONS = ["20261014225051-scheduled-cards", "20261118130000-cron-runs", "20261121105631-scheduled-jobs", "20261121160000-scheduled-job-command-output", "20261126100000-scheduled-delivery", "20261126180000-scheduled-delivery-guards", "20261128061145-mail-sent-once", "20261128222054-scheduled-jobs-next-run-zone", "20261129120000-scheduled-jobs-shadow", "20261202010151-scheduled-job-handovers", "20261224000304-scheduled-job-unsigned-start", "20261224163314-scheduled-job-switched-off-by", "20261228130000-automation-workflows"];
let serial = 0;
function database(): { db: Database; path: string } {
  const path = join(root, `${serial++}.db`);
  const db = new Database(path);
  db.run("PRAGMA journal_mode = WAL");
  db.run("CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT, archived INTEGER DEFAULT 0, delivery_commit TEXT, delivery_branch TEXT, human_ask TEXT)");
  db.run("CREATE TABLE app_settings (id INTEGER PRIMARY KEY)");
  db.run("CREATE TABLE projects (id TEXT PRIMARY KEY, path TEXT)");
  db.run("CREATE TABLE topics (session_key TEXT, name TEXT)");
  db.run("CREATE TABLE messages (session_key TEXT, role TEXT, timestamp TEXT, usage_prompt_tokens INTEGER, usage_completion_tokens INTEGER, cost_cents REAL)");
  for (const file of MIGRATIONS) db.run(readFileSync(join(import.meta.dir, "../../server/db/migrations", `${file}.sql`), "utf8"));
  db.run("INSERT INTO projects (id, path) VALUES ('p1', '/srv/one')");
  return { db, path };
}

const IDS = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|id-[0-9]*-[0-9]+|task-[0-9]+/g;
const clean = (value: unknown) => JSON.parse(JSON.stringify(value ?? null).replace(IDS, "<id>"));
function dump(db: Database) {
  const rows = (sql: string) => (db.query(sql).all() as Record<string, unknown>[]).map(({ id, ...row }) => clean(row));
  return {
    jobs: rows("SELECT * FROM scheduled_jobs ORDER BY name, schedule_json"),
    runs: rows("SELECT r.*, j.name AS job FROM scheduled_job_runs r JOIN scheduled_jobs j ON j.id = r.job_id ORDER BY j.name, r.scheduled_for, r.status, substr(r.occurrence_key, 1, 7)"),
    shadow: rows("SELECT s.*, j.name AS job FROM scheduled_shadow_runs s JOIN scheduled_jobs j ON j.id = s.job_id ORDER BY j.name, s.scheduled_for"),
    handovers: rows("SELECT * FROM scheduled_job_handovers ORDER BY at, actor"),
    tick: rows("SELECT * FROM scheduled_engine_state"),
    tasks: rows("SELECT status, archived, '' AS id FROM tasks ORDER BY status"),
  };
}

function twins() {
  const theirs = database();
  const ours = database();
  const state = { now: "2026-01-01T00:00:00.000Z", zone: "UTC", step: 0, cap: 32 };
  let tasks = 0;
  const clock = () => new Date(state.now);
  const running: ActionExecutor = {
    atomic: false,
    start(job, run) {
      if (job.name.startsWith("fail")) throw new Error("spawn failed");
      return { status: "running", processRef: `p:${run.occurrenceKey}` };
    },
  };
  const card = createCardAction(theirs.db, {
    create(input: { text: string; status: string }) {
      if (input.text.startsWith("fail")) throw new Error("no card");
      const id = `task-${++tasks}`;
      theirs.db.run("INSERT INTO tasks (id, status, archived) VALUES (?, ?, 0)", [id, input.status]);
      return { id };
    },
  } as any);
  theirs.db.run("CREATE TABLE task_labels (task_id TEXT, label TEXT, source TEXT, created_at TEXT)");
  // One engine that lives as long as the scenario; the Rust side is rebuilt at every step, as after a restart.
  const workflow = createWorkflowAction(theirs.db, { command: running, agent: running, now: clock });
  const engine = createScheduleEngine(theirs.db, { executors: { command: running, agent: running, card, workflow: workflow.executor }, now: clock, resolveLocal: () => state.zone, maxConcurrent: () => state.cap });
  const jobs = createJobsService(theirs.db, { engine, workflow, now: clock, resolveLocal: () => state.zone, projectPath: (id) => (theirs.db.query("SELECT path FROM projects WHERE id = ?").get(id) as { path: string } | null)?.path ?? null });
  const cards = createScheduledCardsService(theirs.db, clock, () => state.zone);
  const router = createScheduledJobsRouter({ db: theirs.db, json: (body: unknown, status = 200) => Response.json(body, { status }) } as any, jobs, engine, async () => ["known"]);
  const args = (extra: object = {}) => ({ db: ours.path, now: state.now, zone: state.zone, salt: String(state.step++), ...extra });
  const same = () => expect({ at: state.now, ...dump(ours.db) }).toEqual({ at: state.now, ...dump(theirs.db) });

  return {
    theirs, ours, state, jobs, cards, router, same, args,
    async tick(cap?: number) {
      state.cap = cap ?? 32;
      const theirsOut = engine.tick();
      const oursOut = await rust("tick", args({ cap }));
      same();
      // Ids differ between the sides, so the outcome is compared by its counts.
      const counts = (out: Record<string, unknown[]>) => Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.length]));
      expect({ at: state.now, ...counts(oursOut) }).toEqual({ at: state.now, ...counts(theirsOut as any) });
    },
    async finish(status: "ok" | "error") {
      for (const run of theirs.db.query("SELECT id FROM scheduled_job_runs WHERE status = 'running' ORDER BY scheduled_for, occurrence_key").all() as { id: string }[]) engine.finishRun(run.id, status);
      await rust("finish", args({ input: status }));
      same();
    },
    async close(status: "ok" | "error") {
      for (const run of theirs.db.query("SELECT id FROM scheduled_job_runs WHERE status = 'running' ORDER BY scheduled_for, occurrence_key").all() as { id: string }[]) engine.closeIfOpen(run.id, status, null, { stdoutTail: "said" });
      await rust("close", args({ input: status }));
      same();
    },
    async route(method: string, path: string, body?: unknown, options: { verified?: boolean; query?: Record<string, string> } = {}) {
      const url = new URL(`http://x${path}`);
      for (const [k, v] of Object.entries(options.query ?? {})) url.searchParams.set(k, v);
      const req = new Request(url, { method, headers: { "x-test-verified": options.verified === false ? "0" : "1" }, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
      // A view reads the real clock.
      setSystemTime(new Date(state.now));
      const response = await router(req, url, url.pathname, method).finally(() => setSystemTime());
      const answer = response ? { status: response.status, body: await response.json() } : null;
      // Ids differ between the sides: the path names each side's own.
      const oursPath = await idPath(path);
      const mine = await rust("route", args({ method, path: oursPath, body: body ?? null, query: options.query ?? {}, verified: options.verified !== false }));
      expect({ method, path, answer: clean(mine) }).toEqual({ method, path, answer: clean(answer) });
      same();
      return answer;
    },
  };

  async function idPath(path: string): Promise<string> {
    let out = path;
    for (const theirsRow of theirs.db.query("SELECT id, name FROM scheduled_jobs").all() as { id: string; name: string }[]) {
      if (!out.includes(theirsRow.id)) continue;
      const mine = ours.db.query("SELECT id FROM scheduled_jobs WHERE name = ?").get(theirsRow.name) as { id: string } | null;
      if (mine) out = out.replace(theirsRow.id, mine.id);
    }
    return out;
  }
}

const COMMAND = { kind: "command", argv: ["echo"], stdin: null, cwd: "/srv", env: {}, timeoutSec: 60 };

function addJob(t: ReturnType<typeof twins>, name: string, schedule: object, action: object, next: string | null, extra: Record<string, unknown> = {}) {
  const row = { id: name, name, project_id: "p1", schedule_json: JSON.stringify(schedule), action_json: JSON.stringify(action), enabled: 1, next_run_at: next, created_at: t.state.now, updated_at: t.state.now, ...extra };
  for (const { db } of [t.theirs, t.ours]) db.run(`INSERT INTO scheduled_jobs (${Object.keys(row).join(",")}) VALUES (${Object.keys(row).map(() => "?").join(",")})`, Object.values(row) as any);
}

describe("the engine, step by step", () => {
  for (const [name, from, stepMs, steps] of [
    ["the night the clocks go back", "2026-10-24T23:00:00.000Z", 600_000, 30],
    ["the night the clocks go forward", "2026-03-28T23:00:00.000Z", 900_000, 24],
    ["days with long silences", "2026-01-01T00:00:00.000Z", 5 * 3_600_000 + 1000, 30],
  ] as const) {
    test(name, async () => {
      const t = twins();
      t.state.now = from;
      addJob(t, "a-daily", { kind: "cron", expr: "30 2 * * *", tz: "Europe/Rome" }, COMMAND, from);
      addJob(t, "b-hourly", { kind: "cron", expr: "0 * * * *", tz: "Europe/Rome" }, COMMAND, from);
      addJob(t, "c-every", { kind: "every", minutes: 25 }, { kind: "agent", prompt: "p", chatMode: "fresh" }, from);
      addJob(t, "d-at", { kind: "at", at: new Date(Date.parse(from) + 3_600_000).toISOString() }, COMMAND, new Date(Date.parse(from) + 3_600_000).toISOString());
      addJob(t, "e-card", { kind: "cron", expr: "*/30 * * * *", tz: "UTC" }, { kind: "card", text: "do", status: "todo", labels: ["chore"] }, from);
      addJob(t, "f-shadow", { kind: "cron", expr: "*/20 * * * *", tz: "UTC" }, COMMAND, from, { shadow: 1 });
      addJob(t, "fail-launch", { kind: "every", minutes: 45 }, COMMAND, from);
      addJob(t, "g-window", { kind: "cron", expr: "0 4 * * *", tz: "UTC" }, COMMAND, from, { policy_json: JSON.stringify({ windowMs: 0 }) });
      addJob(t, "h-local", { kind: "cron", expr: "20 20 * * *", tz: "local" }, COMMAND, from, { next_run_zone: "UTC" });
      for (let i = 0; i < steps; i++) {
        t.state.now = new Date(Date.parse(from) + i * stepMs).toISOString();
        if (i === 8) t.state.zone = "Asia/Kolkata";
        if (i === 16) t.state.zone = "America/New_York";
        await t.tick();
        if (i % 3 === 2) await t.finish(i % 2 ? "ok" : "error");
        if (i === 10) for (const { db } of [t.theirs, t.ours]) db.run("UPDATE tasks SET status = 'done'");
      }
      expect(dump(t.theirs.db).runs.length).toBeGreaterThan(20);
    }, 60_000);
  }
});

const STEPS = [
  { title: "Write", action: { kind: "command", argv: ["echo"], cwd: "/srv" } },
  { title: "Publish", ask: true, action: { kind: "agent", prompt: "publish" } },
  { title: "Tell", action: { kind: "command", argv: ["echo"], cwd: "/srv" } },
];

describe("a workflow", () => {
  test("what it may say", async () => {
    for (const input of [null, {}, { steps: [] }, { steps: "x" }, { steps: Array(13).fill(STEPS[0]) }, { steps: [{ action: STEPS[0]!.action }] }, { steps: [{ title: "x", action: { kind: "card" } }] }, { steps: STEPS }]) {
      expect({ input, ...(await rust("workflow_spec", { input })) }).toEqual({ input, ...bun(() => normalizeWorkflowAction(input)) });
    }
  });

  test("its steps, the ok it stops for and the answer are the same on both sides", async () => {
    const t = twins();
    await t.route("POST", "/api/scheduled-jobs", { id: "flow", name: "flow", schedule: { kind: "every", minutes: 1000 }, action: { kind: "workflow", steps: STEPS } });
    await t.route("POST", "/api/scheduled-jobs", { id: "by-agent", name: "by-agent", schedule: { kind: "every", minutes: 1000 }, action: { kind: "workflow", steps: STEPS } }, { verified: false });
    const answer = async (id: string, run: string, step: number, verdict: "approve" | "reject", verified = true) => {
      const runId = (db: Database) => (db.query("SELECT id FROM scheduled_job_runs WHERE workflow_json IS NOT NULL ORDER BY rowid DESC LIMIT 1").get() as { id: string }).id;
      const url = new URL(`http://x/api/scheduled-jobs/${id}/runs/${run === "live" ? runId(t.theirs.db) : run}/${verdict}`);
      const theirs = await t.router(new Request(url, { method: "POST", headers: { "x-test-verified": verified ? "1" : "0" }, body: JSON.stringify({ step }) }), url, url.pathname, "POST");
      const mine = await rust<{ status: number }>("route", t.args({ method: "POST", path: url.pathname.replace(runId(t.theirs.db), runId(t.ours.db)), body: { step }, query: {}, verified }));
      expect(mine.status).toBe(theirs!.status);
      t.same();
    };
    t.state.now = "2026-01-02T00:00:00.000Z";
    await t.tick();
    await t.close("ok");
    await t.tick();
    await answer("flow", "live", 1, "approve", false);
    await answer("flow", "live", 2, "approve");
    await answer("flow", "live", 1, "approve");
    await t.close("ok");
    await t.tick();
    await t.close("ok");
    await t.route("GET", "/api/scheduled-jobs/flow");
    await t.route("POST", "/api/scheduled-jobs/flow/run");
    await t.close("ok");
    await t.tick();
    // Stopped on the ok again: a second «run now» is refused by both.
    await t.route("POST", "/api/scheduled-jobs/flow/run");
    await answer("flow", "live", 1, "reject");
    await t.route("GET", "/api/scheduled-jobs/flow/runs");
  });
});

describe("an agent step of a workflow", () => {
  test("its turn has a key of its own step", async () => {
    const t = twins();
    addJob(t, "letters", { kind: "every", minutes: 1000 }, { kind: "workflow", steps: [{ title: "Draft", ask: false, action: { kind: "agent", prompt: "draft it", chatMode: "fresh" } }] }, t.state.now);
    // The chat tables the pump reads to know whether its turn was already sent.
    for (const sql of ["ALTER TABLE messages ADD id TEXT", "ALTER TABLE messages ADD client_message_id TEXT", "ALTER TABLE messages ADD end_reason TEXT", "ALTER TABLE messages ADD content TEXT", "ALTER TABLE messages ADD blocks TEXT", "CREATE TABLE resend_counts (session_key TEXT, message_id TEXT, attempts INTEGER, last_copy_id TEXT)"]) t.ours.db.run(sql);
    const out = await rust<{ posted: Array<{ clientMessageId: string }> }>("agent", t.args({ reply: { status: 200 } }));
    expect(out.posted.map((body) => body.clientMessageId)).toEqual([`job:letters:${t.state.now}#s0`]);
  });
});

describe("the cap on commands", () => {
  // Rows of one instant are ordered by a random id: the instants differ so the order is the same on both sides.
  test("pending commands start in steps", async () => {
    const t = twins();
    for (let i = 0; i < 7; i++) addJob(t, `j${i}`, { kind: "every", minutes: 1000 }, COMMAND, `2025-12-31T2${i % 4}:0${i}:00.000Z`);
    t.state.now = "2026-01-01T00:00:00.000Z";
    for (const cap of [2, 2, 5, 32]) await t.tick(cap);
  });
});

describe("the door of the jobs", () => {
  test("create, read, change, postpone, run, delete, refusals included", async () => {
    const t = twins();
    const base = { name: "n", schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" }, action: { kind: "command", argv: ["ls"], cwd: "/srv" } };
    const refused: unknown[] = [{}, "not json", [1], { name: " " }, { ...base, enabled: "yes" }, { ...base, schedule: { kind: "cron", expr: "x" } }, { ...base, schedule: null }, { ...base, action: { kind: "card" } }, { ...base, action: { kind: "command", argv: [] } },
      { ...base, projectId: 3 }, { ...base, projectId: "nope" }, { ...base, action: { kind: "command", argv: ["ls"] } }, { ...base, id: "!" }, { ...base, policy: 3 }, { ...base, policy: { windowMs: -1 } }, { ...base, policy: { repeatable: 1 } }, { ...base, deliver: "x" }, { ...base, shadow: "no" },
      { ...base, schedule: { kind: "at", at: "2020-01-01T00:00:00Z" } }, { ...base, action: { kind: "agent", prompt: "p", model: "unknown" } }];
    for (const body of refused) await t.route("POST", "/api/scheduled-jobs", body);
    await t.route("POST", "/api/scheduled-jobs", { ...base, id: "one", policy: { repeatable: false, windowMs: 5 }, deliver: { to: "owner" } });
    await t.route("POST", "/api/scheduled-jobs", { ...base, id: "one" });
    await t.route("POST", "/api/scheduled-jobs", { ...base, name: "two", id: "two", createdBy: "agent:s", projectId: "p1" });
    await t.route("POST", "/api/scheduled-jobs", { ...base, name: "three", id: "three", shadow: true });
    await t.route("POST", "/api/scheduled-jobs", { ...base, name: "four", id: "four", schedule: { kind: "at", at: "2026-02-01T00:00:00Z" } });
    await t.route("POST", "/api/scheduled-jobs", { ...base, name: "five", id: "five", action: { kind: "agent", prompt: "p" }, schedule: { kind: "every", minutes: 60 } }, { verified: false });
    await t.route("GET", "/api/scheduled-jobs");
    await t.route("GET", "/api/scheduled-jobs", undefined, { query: { projectId: "p1" } });
    for (const id of ["one", "two", "nope"]) await t.route("GET", `/api/scheduled-jobs/${id}`);
    for (const body of [{ name: "renamed-one" }, { schedule: { kind: "at", at: "2027-01-01T00:00:00Z" } }, { action: { kind: "agent", prompt: "p" } }, { enabled: 1 }, { deliver: null }, { policy: { windowMs: 9 } }, {}]) await t.route("PATCH", "/api/scheduled-jobs/one", body);
    await t.route("PATCH", "/api/scheduled-jobs/two", { enabled: true }, { verified: false });
    await t.route("POST", "/api/scheduled-jobs/two/run");
    await t.route("PATCH", "/api/scheduled-jobs/two", { enabled: true });
    for (const body of [{}, { minutes: -1 }, { until: "2020-01-01T00:00:00Z" }, { minutes: 100_000 }, { until: "2026-01-01T08:00:00Z" }, { minutes: 30 }]) await t.route("POST", "/api/scheduled-jobs/two/postpone", body);
    await t.route("POST", "/api/scheduled-jobs/four/postpone", { minutes: 30 });
    await t.route("POST", "/api/scheduled-jobs/three/run");
    for (const body of [{ shadow: false }, { shadow: false, handoverBy: "agent", handoverReason: "r" }, { shadow: false, handoverBy: "cutover", handoverReason: " moved " }]) await t.route("PATCH", "/api/scheduled-jobs/three", body);
    await t.route("POST", "/api/scheduled-jobs/one/run");
    await t.route("GET", "/api/scheduled-jobs/one/runs");
    await t.route("GET", "/api/scheduled-jobs/one/runs", undefined, { query: { limit: "0.5" } });
    await t.route("GET", "/api/scheduled-jobs/nope/runs");
    await t.route("DELETE", "/api/scheduled-jobs/one");
    await t.route("DELETE", "/api/scheduled-jobs/one");
    await t.route("GET", "/api/scheduled-jobs/one/runs");
    await t.route("PUT", "/api/scheduled-jobs/two");
    expect(await rust("next_due", t.args())).toEqual(nextDueInstant(t.theirs.db, new Date(t.state.now))?.toISOString() ?? null);
  }, 60_000);

  test("the board's recurrences", async () => {
    const t = twins();
    const input = { projectId: "p1", text: " water ", status: "todo", labels: ["chore", "nope", "decisione", "visibile"], cron: "0 9 * * 1" };
    const run = async (op: string, theirs: () => unknown, extra: object) => {
      let expected: unknown;
      try { expected = { value: theirs() ?? null }; } catch (error) { expected = { error: (error as Error).message, status: (error as { status: number }).status }; }
      expect(clean(await rust(`cards.${op}`, t.args(extra)))).toEqual(clean(expected));
      t.same();
    };
    for (const bad of [{ ...input, text: 3 }, { ...input, text: " " }, { ...input, status: "done" }, { ...input, cron: "x" }, { ...input, timeZone: 3 }, { ...input, timeZone: "No/Where" }, { ...input, projectId: "" }]) await run("create", () => t.cards.create(bad as any), { input: bad });
    await run("create", () => t.cards.create(input), { input });
    const theirs = (t.theirs.db.query("SELECT id FROM scheduled_jobs").get() as { id: string }).id;
    const ours = (t.ours.db.query("SELECT id FROM scheduled_jobs").get() as { id: string }).id;
    await run("list", () => t.cards.list("p1"), { project: "p1" });
    await run("enable", () => t.cards.setEnabled(theirs, "p1", false), { id: ours, project: "p1", input: false });
    const change = { ...input, text: "feed", timeZone: "Europe/Rome", enabled: true };
    await run("update", () => t.cards.update(theirs, "p1", change), { id: ours, project: "p1", input: change });
    await run("update", () => t.cards.update(theirs, "other", change), { id: ours, project: "other", input: change });
    await run("enable", () => t.cards.setEnabled(theirs, "p1", true), { id: ours, project: "p1", input: true });
    await run("remove", () => t.cards.remove(theirs, "p1"), { id: ours, project: "p1" });
    await run("list", () => t.cards.list("p1"), { project: "p1" });
  });

  test("the recurring report closes itself", async () => {
    const t = twins();
    addJob(t, "c", { kind: "cron", expr: "0 9 * * *", tz: "UTC" }, { kind: "card", text: "r", status: "todo", labels: [], prompt: "report" }, t.state.now);
    for (const { db } of [t.theirs, t.ours]) {
      db.run("INSERT INTO tasks (id, status) VALUES ('t1', 'review'), ('t2', 'review'), ('t3', 'review')");
      db.run("UPDATE tasks SET delivery_branch = 'b' WHERE id = 't2'");
      db.run("INSERT INTO scheduled_job_runs (id, job_id, occurrence_key, scheduled_for, status, task_id, created_at) VALUES ('r1','c','1','x','ok','t1','x'), ('r2','c','2','x','ok','t2','x')");
    }
    for (const id of ["t1", "t2", "t3"]) for (const question of [true, false]) for (const summary of [null, " ", "done"]) {
      expect(await rust("report_closes", t.args({ id, question, summary }))).toBe(reportClosesItself(t.theirs.db, id, { hasRealQuestion: question, summary }));
    }
  });

  test("the other scheduler: sync, history and its routes", async () => {
    const t = twins();
    const script: Record<string, string> = {
      "list --json --all": JSON.stringify({ jobs: [{ id: "x", name: "X", state: { lastRunAtMs: 1_767_225_600_000 } }, { id: "mine", state: {} }, { id: "broken", state: { lastRunAtMs: 5 } }] }),
      "runs --id x --json --limit 50": JSON.stringify({ entries: [{ runAtMs: 1_767_225_600_000, ts: 1_767_225_660_000, durationMs: 60_000, status: "ok", output: "o".repeat(1200) }, { runAtMs: "no" }, { runAtMs: 1_767_000_000_000, error: "e" }] }),
      "enable --id x": "", "rm --id x": "", "run --id x --json": "{\"ok\":true}", "run --id y --json": "{\"ok\":false,\"reason\":\"busy\"}",
    };
    const cli: CronCli = async (a) => (a.join(" ") in script ? { ok: true, stdout: script[a.join(" ")]! } : { ok: false, status: 502, message: "unscripted" });
    // AUTO-06: `mine` is on in Topics, `broken` has a copy that is switched off there.
    addJob(t, "mine", { kind: "every", minutes: 5 }, COMMAND, t.state.now);
    addJob(t, "broken", { kind: "every", minutes: 5 }, COMMAND, t.state.now);
    for (const { db } of [t.theirs, t.ours]) {
      db.run("UPDATE scheduled_jobs SET enabled = 0 WHERE id = 'broken'");
      db.run("INSERT INTO topics VALUES ('s', 'X')");
      db.run("INSERT INTO messages VALUES ('s','assistant','2026-01-01T00:00:30.000Z', 100, 7, 12.5), ('s','assistant','2026-01-01T00:00:40.000Z', 1, 1, NULL)");
    }
    for (let i = 0; i < 2; i++) expect(await rust("cron_sync", t.args({ script }))).toEqual(await syncCronRuns(t.theirs.db, cli) as any);
    for (const job of [null, "x", "none"]) expect(await rust("cron_list", t.args({ job }))).toEqual(listCronRuns(t.theirs.db, { jobId: job }));

    const frames: unknown[] = [];
    const json = (body: unknown, status = 200) => Response.json(body, { status });
    const matchRoute = (path: string, pattern: string) => {
      const a = path.split("/"), b = pattern.split("/");
      if (a.length !== b.length) return null;
      const out: Record<string, string> = {};
      for (let i = 0; i < a.length; i++) if (b[i]!.startsWith(":")) out[b[i]!.slice(1)] = decodeURIComponent(a[i]!); else if (a[i] !== b[i]) return null;
      return out;
    };
    process.env.NODE_ENV = "test";
    const router = createCronRouter({ db: t.theirs.db, json, matchRoute, readJSON: (r: Request) => r.json().catch(() => null), broadcastToAll: (f: unknown) => frames.push(f) } as any, cli);
    for (const [method, path, body] of [["GET", "/api/cron/jobs"], ["GET", "/api/cron/runs"], ["POST", "/api/cron/runs/sync"], ["PATCH", "/api/cron/jobs/x", "{}"], ["PATCH", "/api/cron/jobs/x", "{\"enabled\":true}"], ["PATCH", "/api/cron/jobs/x", "{\"enabled\":false}"], ["PATCH", "/api/cron/jobs/mine", "{\"enabled\":true}"], ["PATCH", "/api/cron/jobs/mine", "{\"enabled\":false}"],
      ["PATCH", "/api/cron/jobs/broken", "{\"enabled\":true}"], ["POST", "/api/cron/jobs/broken/run"], ["DELETE", "/api/cron/jobs/broken"],
      ["POST", "/api/cron/jobs/x/run"], ["POST", "/api/cron/jobs/y/run"], ["POST", "/api/cron/jobs/mine/run"], ["DELETE", "/api/cron/jobs/x"], ["DELETE", "/api/cron/jobs/mine"], ["DELETE", "/api/cron/jobs/z"], ["GET", "/api/cron/jobs/x"]] as const) {
      frames.length = 0;
      const url = new URL(`http://x${path}`);
      const response = await router(new Request(url, { method, ...(body ? { body } : {}) }), url, path, method);
      const answer = response ? { status: response.status, body: await response.json() } : null;
      expect({ method, path, ...(await rust("cron_route", t.args({ script, method, path, body: body ?? "" }))) }).toEqual({ method, path, answer, frames: [...frames] });
    }
  });
});

// ── What an occurrence launches and what it sends ───────────────────────────

import { createCommandAction, type CommandRunner } from "../../server/schedule/command-action";
import { createRegistryRunner } from "../../server/schedule/command-runner";
import { createAgentAction } from "../../server/schedule/agent-action";
import { createAgentChatDoor } from "../../server/schedule/agent-chat-door";
import { createOwnerAlert } from "../../server/schedule/deliver/owner-alert";
import { createDeliveryRegistry } from "../../server/schedule/deliver/registry";
import { createRunDelivery } from "../../server/schedule/deliver/run-delivery";
import { createSender } from "../../server/schedule/deliver/send";
import { chmodSync, existsSync, writeFileSync } from "node:fs";

/** The same statement on both databases. */
const both = (t: ReturnType<typeof twins>, sql: string, ...values: unknown[]) => {
  for (const { db } of [t.theirs, t.ours]) db.run(sql, values as any);
};
const rowsOf = (db: Database, sql: string) => db.query(sql).all();
const sameRows = (t: ReturnType<typeof twins>, sql: string) => expect(rowsOf(t.ours.db, sql)).toEqual(rowsOf(t.theirs.db, sql));

function addRun(t: ReturnType<typeof twins>, id: string, job: string, status: string, patch: Record<string, unknown> = {}) {
  const row = { id, job_id: job, occurrence_key: id, scheduled_for: t.state.now, status, created_at: t.state.now, ...patch };
  both(t, `INSERT INTO scheduled_job_runs (${Object.keys(row).join(",")}) VALUES (${Object.keys(row).map(() => "?").join(",")})`, ...Object.values(row));
}

describe("delivery of a finished run", () => {
  test("once, through the adapter, with the alert after three failures", async () => {
    const t = twins();
    t.state.now = "2026-11-26T12:00:00.000Z";
    both(t, "CREATE TABLE task_comments (task_id TEXT, kind TEXT, content TEXT, created_at TEXT)");
    both(t, "CREATE TABLE notices (subject TEXT, title TEXT, body TEXT, key TEXT)");
    // The adapter logs what it was given and answers by the title of the job.
    const script = join(root, "adapter.sh");
    writeFileSync(script, `#!/bin/sh\nbody=$(cat)\nprintf '%s|%s|%s|%s\\n' "$*" "$body" "$TOPICS_JOB_ID" "$EXTRA" >> "$LOG"\ncase "$EXTRA" in bad*) echo "first" >&2; echo "no route" >&2; exit 3;; slow*) kill -9 $$;; esac\nexit 0\n`);
    chmodSync(script, 0o755);
    const settingFor = (log: string, extra: object = {}) => JSON.stringify({ adapter: { argv: [script, "--chat", "{chat}", "--thread", "{thread}", "{key}"], env: { LOG: log, EXTRA: "{title}" } }, owner: { channel: "c", chat: "me", thread: "" }, ...extra });
    const logs = { theirs: join(root, "theirs.log"), ours: join(root, "ours.log") };
    const jobs: [string, unknown][] = [["ok-job", { to: "owner" }], ["bad-job", { chat: "x", thread: "7" }], ["slow-job", { to: "owner" }], ["nowhere", {}], ["silent", { to: "owner" }]];
    for (const [name, deliver] of jobs) addJob(t, name, { kind: "every", minutes: 10 }, COMMAND, null, { deliver_json: JSON.stringify(deliver) });
    addRun(t, "r1", "ok-job", "ok", { finished_at: t.state.now, stdout_tail: "hello" });
    addRun(t, "r2", "bad-job", "error", { finished_at: t.state.now, stdout_tail: "", exit_code: 2 });
    addRun(t, "r3", "slow-job", "ok", { finished_at: t.state.now, stdout_tail: "text" });
    addRun(t, "r4", "nowhere", "ok", { finished_at: t.state.now, stdout_tail: "text" });
    addRun(t, "r5", "silent", "ok", { finished_at: t.state.now, stdout_tail: "NO_REPLY" });
    addRun(t, "r6", "silent", "timeout", { finished_at: t.state.now });
    for (let i = 0; i < 3; i++) addRun(t, `e${i}`, "bad-job", "error", { finished_at: t.state.now, stdout_tail: `boom ${i}`, exit_code: 1 });

    const sweep = async (quiet: boolean, boot = false) => {
      const extra = quiet ? { quietHours: { from: "00:00", to: "23:59", tz: "UTC" } } : {};
      const clock = () => new Date(t.state.now);
      const settings = () => parseDeliverySettings(settingFor(logs.theirs, extra), {});
      const registry = createDeliveryRegistry(t.theirs.db, clock);
      const sender = createSender({ registry, settings, env: { PATH: process.env.PATH }, wait: async () => {} });
      const alert = createOwnerAlert({ db: t.theirs.db, sender, settings, now: clock, notice: (n) => t.theirs.db.run("INSERT INTO notices VALUES (?, ?, ?, ?)", [n.subject, n.title, n.body, n.dedupeKey]) });
      if (boot) registry.recoverAtBoot();
      await createRunDelivery({ db: t.theirs.db, sender, alert, settings, now: clock }).sweep();
      await Bun.sleep(300); // the alert goes out on its own promise
      await rust("delivery", t.args({ delivery: settingFor(logs.ours, extra), boot }));
      for (const sql of ["SELECT key, kind, state, attempts, detail FROM deliveries ORDER BY key", "SELECT * FROM owner_alerts ORDER BY scope", "SELECT * FROM notices ORDER BY key"]) sameRows(t, sql);
      const sent = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").sort() : []);
      expect(sent(logs.ours)).toEqual(sent(logs.theirs));
    };
    await sweep(true);
    await sweep(false);
    await sweep(false);
    // A send cut mid-way is judged at boot and never started again.
    both(t, "UPDATE deliveries SET state = 'delivering' WHERE key = 'r1'");
    t.state.now = "2026-11-26T13:00:00.000Z";
    await sweep(false, true);
    expect(rowsOf(t.ours.db, "SELECT state FROM deliveries WHERE key = 'r1'")).toEqual([{ state: "unknown" }]);
  }, 60_000);
});

describe("a command that runs", () => {
  test("closed from what it left, interrupted once, stopped over its limit", async () => {
    const t = twins();
    t.state.now = "2026-05-05T10:00:00.000Z";
    const names = ["ended", "failed", "nocode", "lost", "reused", "unknown", "noident", "overtime", "young", "walled"];
    const world = {
      groups: [] as { processId: string; ownerKey: string; pgid: number }[], alive: {} as Record<string, string>, identity: {} as Record<string, string>,
      exit: { "p-ended": 0, "p-failed": 7, "p-walled": 124 } as Record<string, number>, timedOut: { "p-walled": true },
    };
    names.forEach((name, i) => {
      addJob(t, name, { kind: "every", minutes: 10 }, COMMAND, null);
      addRun(t, `run-${name}`, name, "running", { process_ref: `p-${name}`, started_at: name === "overtime" ? "2026-05-05T09:00:00.000Z" : t.state.now });
      if (name !== "lost") world.groups.push({ processId: `p-${name}`, ownerKey: `job:${name}`, pgid: i + 1 });
      world.alive[i + 1] = name === "unknown" ? "fail" : "yes";
    });
    world.identity[names.indexOf("reused") + 1] = "other";
    world.identity[names.indexOf("noident") + 1] = "none";
    world.groups.push({ processId: "p-orphan", ownerKey: "job:gone", pgid: 99 }, { processId: "p-other", ownerKey: "topic:x", pgid: 98 });
    world.alive[99] = "yes";

    const stopped: string[] = [];
    let closed = 0;
    // The production runner over the same fake registry and probes; only the files are faked.
    const groups = () => world.groups.map((g) => ({ ...g, leaderPid: g.pgid, leaderStartTime: "s" }));
    const real = createRegistryRunner({
      groupAlive: (pgid) => { if (world.alive[pgid] === "fail") throw new Error("probe"); return world.alive[pgid] === "yes"; },
      identityOf: (pid) => (world.identity[pid] === "none" ? null : ({ pid, pgid: pid, startTime: world.identity[pid] ?? "s" }) as any),
    }, { list: groups as any });
    const runner: CommandRunner = {
      ...real,
      start: () => ({ processId: "x" }),
      report: (id) => (id in world.exit ? { exitCode: world.exit[id]!, timedOut: !!(world.timedOut as Record<string, boolean>)[id] } : null),
      stop: (id) => { stopped.push(id); },
      tails: (id) => ({ stdout: `out of ${id}`, stderr: "err" }),
    };
    const engine = createScheduleEngine(t.theirs.db, { executors: {}, now: () => new Date(t.state.now) });
    const action = createCommandAction(t.theirs.db, engine, { runner, projectPath: () => null, onClosed: () => { closed++; }, now: () => new Date(t.state.now) });
    const compare = async (extra: object, work: () => void) => {
      stopped.length = 0;
      closed = 0;
      work();
      expect(await rust("command", t.args({ world, ...extra }))).toEqual({ stopped, closed });
      sameRows(t, "SELECT job_id, occurrence_key, status, reason, exit_code, stdout_tail, stderr_tail, finished_at FROM scheduled_job_runs ORDER BY job_id, occurrence_key");
    };
    await compare({}, () => action.executor.sweep!(new Date(t.state.now)));
    await compare({}, () => action.executor.sweep!(new Date(t.state.now)));
    for (const [runId, extra] of [["run-young", { exitCode: null, stopped: true, timedOut: false }], ["run-noident", { exitCode: null, stopped: false, timedOut: false }], ["run-unknown", { exitCode: 0, stopped: false, timedOut: false }], ["nope", { exitCode: 0, stopped: false, timedOut: false }]] as const) {
      const end = { processId: `p-${runId.slice(4)}`, runId, ...extra };
      await compare({ end }, () => action.ended(end));
    }
  });
});

describe("a chat turn of a job", () => {
  const scenarios: { name: string; reply: object; answer?: { end_reason: string | null; content: string; blocks?: string; timestamp?: string } }[] = [
    { name: "done", reply: {}, answer: { end_reason: "done", content: "all good\nNO_REPLY" } },
    { name: "failed", reply: {}, answer: { end_reason: "done", content: "AUTOMATION_FAILED no disk\nmore" } },
    { name: "blocks", reply: {}, answer: { end_reason: "done", content: " ", blocks: JSON.stringify([{ kind: "text", text: "a" }, { kind: "tool" }, { kind: "text", text: "b" }]) } },
    { name: "refusal", reply: {}, answer: { end_reason: "done", content: "x", blocks: JSON.stringify([{ kind: "error" }]) } },
    { name: "other-end", reply: {}, answer: { end_reason: "error", content: "x" } },
    { name: "cut-recent", reply: {}, answer: { end_reason: "cut-by-restart", content: "" } },
    { name: "cut-old", reply: {}, answer: { end_reason: null, content: "", timestamp: "2020-01-01T00:00:00.000Z" } },
    { name: "no-answer", reply: {} },
    { name: "duplicate", reply: { status: 409, code: "duplicate_message" }, answer: { end_reason: "done", content: "ok" } },
    { name: "in-flight", reply: { status: 409, code: "stream_in_flight" } },
    { name: "down", reply: { status: 500 } },
  ];
  for (const scenario of scenarios) {
    test(scenario.name, async () => {
      const t = twins();
      t.state.now = "2026-05-05T10:00:00.000Z";
      for (const { db } of [t.theirs, t.ours]) {
        db.run("DROP TABLE messages");
        db.run("CREATE TABLE messages (id TEXT, session_key TEXT, role TEXT, client_message_id TEXT, content TEXT, blocks TEXT, tool_calls TEXT, end_reason TEXT, latency_ms INTEGER, timestamp TEXT)");
        db.run("CREATE TABLE resend_counts (session_key TEXT, message_id TEXT, attempts INTEGER, free_probes INTEGER, last_copy_id TEXT)");
      }
      addJob(t, "agent", { kind: "at", at: t.state.now }, { kind: "agent", prompt: "work", chatMode: "fresh", model: "m" }, t.state.now);
      // The turn the fake route stores: the row under the key of the occurrence, then the answer.
      const posted: any[] = [];
      const store = (db: Database) => {
        if (!scenario.answer) return;
        db.run("INSERT INTO messages (id, session_key, role, client_message_id) VALUES ('u', 'chat:agent', 'user', ?)", [`job:agent:${t.state.now}`]);
        db.run("INSERT INTO messages (id, session_key, role, end_reason, content, blocks, timestamp) VALUES ('a', 'chat:agent', 'assistant', ?, ?, ?, ?)",
          [scenario.answer.end_reason, scenario.answer.content, scenario.answer.blocks ?? "[]", scenario.answer.timestamp ?? t.state.now]);
      };
      const archived: string[] = [];
      const door = createAgentChatDoor({
        db: t.theirs.db, turnLive: () => false, createChat: (i) => `chat:${i.name}`, archiveChat: (k) => { archived.push(k); }, now: () => Date.parse(t.state.now),
        route: async (req) => {
          posted.push(await req.json());
          store(t.theirs.db);
          const reply = scenario.reply as { status?: number; code?: string };
          return Response.json({ code: reply.code }, { status: reply.status ?? 200, headers: {} });
        },
      });
      // The answer of a 200 is a stream in Bun; an empty body ends at once.
      const route = door.route;
      door.route = async (...a) => { const r = await route(...a); return r && r.status === 200 ? new Response(null) : r; };
      let executor!: ActionExecutor;
      const engine = createScheduleEngine(t.theirs.db, { executors: { get agent() { return executor; } } as any, now: () => new Date(t.state.now) });
      const action = createAgentAction(t.theirs.db, engine, { chat: door, now: () => new Date(t.state.now) });
      executor = action.executor;
      engine.tick();
      await action.idle();
      // The fake route of the Rust side stores nothing, so the rows are put first: both read the same chat.
      store(t.ours.db);
      const mine = await rust("agent", t.args({ reply: scenario.reply }));
      // With the row already there Rust does not post again, as Bun would not at its next sweep.
      expect(mine.posted).toEqual(scenario.answer ? [] : posted.map((p) => ({ ...p, scheduledJob: { jobId: "agent", runId: expect.any(String) } })));
      expect(mine.archived).toEqual(archived);
      sameRows(t, "SELECT job_id, occurrence_key, status, reason, stdout_tail, process_ref, finished_at FROM scheduled_job_runs");
    });
  }
});
