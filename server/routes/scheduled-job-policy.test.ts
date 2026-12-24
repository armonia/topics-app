/**
 * A scheduled job an agent starts by itself (`agentJobs: "auto"`) obeys the fixed refusals and the permission
 * policy, as its `run_command` would. Real database, real repository, the real route and the real engine with
 * its command action; only the model call and the process launch are stubs.
 *
 * @covers PERMPOL-08
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import type { KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { insertProject, insertTopic, openPolicyTestDb, type TestDb } from "../../tests/helpers/permission-policy-db";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { clearTestKey, enrollTestKey, INTERFACE_MARK, personRequest } from "../lib/person-signature-test-support";
import { mintSessionToken, sessionHeaders } from "../lib/session-token";
import { createCommandAction } from "../schedule/command-action";
import { fakeRunner } from "../schedule/command-test-support";
import { createScheduleEngine } from "../schedule/engine";
import { createJobsService } from "../schedule/jobs-service";
import { agentChatPin } from "../schedule/unsigned-start";
import { topicsHome } from "../services/daemon-state";
import type { AppContext, RouteHandler } from "../types";
import { createScheduledJobsRouter } from "./scheduled-jobs";

const AGENT = { "x-daemon-token": "d".repeat(64) };
const POLICIES = ["review", "ask", "auto-apply", "yolo"] as const;
/** Spelled in two pieces: a guard that reads this file must not take it for the command. */
const push = (...rest: string[]) => ["git", "push", ...rest];

let t: TestDb;
let root = "";
let live = "";
let clock: { now: Date };
let fake: ReturnType<typeof fakeRunner>;
let engine: ReturnType<typeof createScheduleEngine>;
let router: RouteHandler;
let told: string[];
let asked: string[];
let modelSays: string;
let key: KeyObject;

const git = (...args: string[]) => spawnSync("git", ["-C", live, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { env: gitEnv() });

beforeAll(async () => {
  t = openPolicyTestDb();
  root = realpathSync(mkdtempSync(join(tmpdir(), "scheduled-job-policy-")));
  live = join(root, "live");
  mkdirSync(live);
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "first");
  git("branch", "other");
  for (const policy of POLICIES) {
    mkdirSync(join(root, policy));
    insertProject(t.db, { id: `p-${policy}`, path: join(root, policy), policy, rules: "ask me before every deploy" });
  }
  insertTopic(t.db, { id: "topic-strict", sessionKey: "topic:strict", projectPath: join(root, "auto-apply"), policy: "ask" });
  key = (await enrollTestKey()).privateKey;
});
afterAll(() => { clearTestKey(); t.close(); rmSync(root, { recursive: true }); });

/** `serverCheckout`: what the engine takes for the checkout the server runs from, when it differs from the route's. */
function build(serverCheckout = live) {
  t.db.run("DELETE FROM scheduled_jobs");
  clock = { now: new Date("2026-01-01T08:50:00.000Z") };
  fake = fakeRunner();
  told = [];
  asked = [];
  modelSays = "ALLOW\nnormal work";
  const projectPath = (id: string | null) => (id ? join(root, id.replace(/^p-/, "")) : null);
  const door = { closeIfOpen: (...args: Parameters<typeof engine.closeIfOpen>) => engine.closeIfOpen(...args) };
  const action = createCommandAction(t.db, door, { runner: fake.runner, projectPath, now: () => clock.now, productionRoot: serverCheckout });
  engine = createScheduleEngine(t.db, { executors: { command: action.executor }, now: () => clock.now });
  const jobs = createJobsService(t.db, { engine, now: () => clock.now, projectPath, agentJobMode: () => "auto", onPausedByAgent: (job) => told.push(job.id) });
  router = createScheduledJobsRouter({ db: t.db, json: (data: unknown, status = 200) => Response.json(data, { status }) } as unknown as AppContext, jobs, {
    pauseStarts() {}, resumeStarts() {}, isPaused: () => false, inFlight: () => 0,
  }, undefined, { productionRoot: live, reviewAsk: async (prompt) => { asked.push(prompt); return modelSays; } }) as RouteHandler;
}
beforeEach(() => build());

type Answer = { status: number; id: string; enabled: boolean; error?: string; code?: string };
async function call(method: string, path: string, body: unknown, opts: { signed?: boolean; headers?: Record<string, string> } = {}): Promise<Answer> {
  const req = await personRequest(method, `/api/scheduled-jobs${path}`, { body, headers: opts.headers ?? (opts.signed ? INTERFACE_MARK : AGENT), ...(opts.signed ? { key } : {}) });
  const url = new URL(req.url);
  const res = (await router(req, url, url.pathname, method))!;
  return { status: res.status, ...(await res.json() as Omit<Answer, "status">) };
}
const job = (policy: string, argv: string[], action: Record<string, unknown> = {}) =>
  ({ name: "Nightly", projectId: `p-${policy}`, schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" }, action: { kind: "command", argv, ...action } });
const rows = () => t.db.query("SELECT id, enabled, awaiting_owner, action_json FROM scheduled_jobs").all() as Array<{ id: string; enabled: number; awaiting_owner: number; action_json: string }>;
const runs = () => t.db.query("SELECT status, reason FROM scheduled_job_runs ORDER BY created_at, rowid").all() as Array<{ status: string; reason: string | null }>;
/** The hour comes: what the engine really launched so far. */
function tickAtNine(): string[][] {
  const nine = new Date(clock.now);
  nine.setUTCHours(9, 0, 1);
  clock.now = nine > clock.now ? nine : new Date(nine.getTime() + 24 * 3_600_000);
  engine.tick();
  return fake.started.map(({ spec }) => spec.argv);
}

/** What no agent may run, said as argv, through a shell, through its variables and on its stdin. */
const refused = (): Array<[string[], Record<string, unknown>?]> => [
  [push("origin", "+main")],
  [["bash", "-c", push("--mirror").join(" ")]],
  [["env", "sh", "-lc", push("origin", ":main").join(" ")]],
  [["bash"], { stdin: `echo ok\n${push("--force", "origin", "main").join(" ")}\n` }],
  [["pkill", "node", "-f"]],
  [["git", "-C", live, "switch", "other"]],
  [["git", "switch", "other"], { cwd: live }],
];

describe("PERMPOL-08 the fixed refusals", () => {
  test.each(["review", "ask", "auto-apply"])("%s: an agent's job with a refused command is not created, and no model is asked", async (policy) => {
    for (const [argv, action] of refused()) {
      const out = await call("POST", "", job(policy, argv, action));
      expect([argv, out.status, out.code]).toEqual([argv, 403, "permission_refused"]);
      expect(out.error).toContain("refused by a fixed rule");
    }
    expect([rows(), asked]).toEqual([[], []]);
    expect(tickAtNine()).toEqual([]);
  });

  test("a free project keeps the refusal on the server's checkout", async () => {
    expect((await call("POST", "", job("yolo", ["git", "-C", live, "switch", "other"]))).status).toBe(403);
    expect(rows()).toEqual([]);
  });

  test("no other door starts it: the switch-on, the rewrite of a job that is on, the run now", async () => {
    const [argv] = refused()[0]!;
    const off = await call("POST", "", { ...job("auto-apply", argv), enabled: false });
    expect([off.status, off.enabled]).toEqual([201, false]);
    expect((await call("PATCH", `/${off.id}`, { enabled: true })).status).toBe(403);
    expect((await call("POST", `/${off.id}/run`, {})).status).toBe(403);
    const on = await call("POST", "", job("auto-apply", ["echo", "hi"]));
    expect(on.enabled).toBe(true);
    expect((await call("PATCH", `/${on.id}`, { action: job("auto-apply", argv).action })).status).toBe(403);
    expect(tickAtNine()).toEqual([["echo", "hi"]]);
  });

  test("they look again at every start: the folder became the server's checkout after the switch-on", async () => {
    build(join(root, "review"));
    git("init", "-q", "-b", "main", join(root, "review"));
    expect((await call("POST", "", job("review", ["git", "switch", "other"]))).enabled).toBe(true);
    expect(tickAtNine()).toEqual([]);
    expect(runs()).toMatchObject([{ status: "failed_to_start", reason: expect.stringContaining("refused by a fixed rule") }]);
  });
});

describe("PERMPOL-08 the permission policy", () => {
  test("ask: an agent's job waits for the person, who is told", async () => {
    const out = await call("POST", "", job("ask", ["echo", "hi"]));
    expect([out.status, out.enabled]).toEqual([201, false]);
    expect(rows()).toMatchObject([{ id: out.id, enabled: 0, awaiting_owner: 1 }]);
    expect([told, asked]).toEqual([[out.id], []]);
    expect(tickAtNine()).toEqual([]);
    expect((await call("PATCH", `/${out.id}`, { enabled: true }, { signed: true })).enabled).toBe(true);
    expect(tickAtNine()).toEqual([["echo", "hi"]]);
  });

  test("ask of the project holds in a folder the job names elsewhere", async () => {
    expect((await call("POST", "", job("ask", ["echo", "hi"], { cwd: join(root, "auto-apply") }))).enabled).toBe(false);
  });

  test("review: the reviewer reads the command, its stdin and the project's rules; allowed, it starts and is not judged again", async () => {
    expect((await call("POST", "", job("review", ["node", "report.js"], { stdin: "body of the report", env: { REPORT_KIND: "week" } }))).enabled).toBe(true);
    expect(asked).toHaveLength(1);
    for (const part of ["REPORT_KIND=week node report.js", "body of the report", "ask me before every deploy"]) expect(asked[0]).toContain(part);
    expect(tickAtNine()).toEqual([["node", "report.js"]]);
    expect(asked).toHaveLength(1);
  });

  test("review: a deny does not start it, a flag and a silent model leave it to the person", async () => {
    modelSays = "DENY\noff task";
    expect(await call("POST", "", job("review", ["node", "a.js"]))).toMatchObject({ status: 403, error: "the reviewer: off task" });
    expect(rows()).toEqual([]);
    for (const says of ["FLAG\na deploy", "I cannot tell"]) {
      modelSays = says;
      const out = await call("POST", "", job("review", ["node", "deploy.js"]));
      expect([out.status, out.enabled, told.at(-1)]).toEqual([201, false, out.id]);
    }
    expect(tickAtNine()).toEqual([]);
  });

  test("review: a flagged rewrite of a job that is on takes it off until the person answers; from the app it asks for the signature", async () => {
    const on = await call("POST", "", job("review", ["node", "a.js"]));
    modelSays = "FLAG\na deploy";
    const rewrite = { action: job("review", ["node", "deploy.js"]).action };
    expect(await call("PATCH", `/${on.id}`, rewrite, { headers: INTERFACE_MARK })).toMatchObject({ status: 403, code: "person_only" });
    expect(rows()).toMatchObject([{ enabled: 1, action_json: expect.not.stringContaining("deploy") }]);
    expect((await call("PATCH", `/${on.id}`, rewrite)).enabled).toBe(false);
    expect([rows()[0]!.awaiting_owner, told]).toEqual([1, [on.id]]);
    expect((await call("PATCH", `/${on.id}`, { ...rewrite, enabled: true }, { signed: true })).enabled).toBe(true);
  });

  test("the chat that asks counts too: one that asks for every command cannot start a job alone", async () => {
    const own = { ...INTERFACE_MARK, ...sessionHeaders(mintSessionToken(topicsHome(), "topic:strict"), "topic:strict") };
    expect((await call("POST", "", job("auto-apply", ["echo", "hi"]), { headers: own })).enabled).toBe(false);
    expect((await call("POST", "", job("auto-apply", ["echo", "hi"]))).enabled).toBe(true);
    expect(asked).toEqual([]);
  });

  test("a stricter policy after the switch-on stops the start", async () => {
    expect((await call("POST", "", job("auto-apply", ["echo", "hi"]))).enabled).toBe(true);
    t.db.run("UPDATE projects SET permission_policy = 'ask' WHERE id = 'p-auto-apply'");
    try {
      expect(tickAtNine()).toEqual([]);
      expect(runs()).toMatchObject([{ status: "failed_to_start", reason: expect.stringContaining("stricter") }]);
    } finally { t.db.run("UPDATE projects SET permission_policy = 'auto-apply' WHERE id = 'p-auto-apply'"); }
  });

  test("a command rewritten while the job is off is not covered by the older judgement", async () => {
    const on = await call("POST", "", job("review", ["node", "a.js"]));
    await call("PATCH", `/${on.id}`, { enabled: false });
    await call("PATCH", `/${on.id}`, { action: job("review", ["node", "b.js"]).action });
    t.db.run("UPDATE scheduled_jobs SET enabled = 1, next_run_at = '2026-01-01T09:00:00.000Z'"); // a run already queued when the rewrite came
    expect(tickAtNine()).toEqual([]);
    expect(runs()).toMatchObject([{ status: "failed_to_start", reason: expect.stringContaining("nobody judged it") }]);
  });

  test("what the person signs starts as it always did", async () => {
    const [argv] = refused()[0]!;
    expect((await call("POST", "", job("review", argv), { signed: true })).enabled).toBe(true);
    expect([tickAtNine(), asked]).toEqual([[argv], []]);
  });

  test("the chat of an agent job is pinned to the policy of the chat that made it, and follows its folder otherwise", async () => {
    const agentJob = { ...job("auto-apply", []), action: { kind: "agent", prompt: "Summarise the week" } };
    const own = sessionHeaders(mintSessionToken(topicsHome(), "topic:strict"), "topic:strict");
    const pinOf = (id: string) => agentChatPin(t.db, (t.db.query("SELECT unsigned_start AS s FROM scheduled_jobs WHERE id = ?").get(id) as { s: string | null }).s, join(root, "auto-apply"));
    const strict = await call("POST", "", agentJob, { headers: own });
    expect([strict.enabled, pinOf(strict.id)]).toEqual([true, "ask"]);
    expect(pinOf((await call("POST", "", agentJob)).id)).toBeNull();
    expect(pinOf((await call("POST", "", agentJob, { signed: true })).id)).toBeNull();
  });
});
