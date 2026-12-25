/**
 * What the person approved is what runs: a job rewritten, moved in time, taken out of its trial or switched on
 * by an agent never borrows the owner's approval, whichever door it comes from. The real route and the real
 * engine (`tests/helpers/scheduled-job-harness.ts`).
 *
 * @covers PERMPOL-08
 * @covers PERSON-SIG-16
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { INTERFACE_MARK } from "../lib/person-signature-test-support";
import { mintSessionToken, sessionHeaders } from "../lib/session-token";
import { topicsHome } from "../services/daemon-state";
import { commandJob, openJobsHarness, push, type JobsHarness } from "../../tests/helpers/scheduled-job-harness";

let h: JobsHarness;
beforeAll(async () => { h = await openJobsHarness("scheduled-job-rewrites-"); });
afterAll(() => h.close());
beforeEach(() => h.build());

const FORBIDDEN = push("origin", "+main");
const agentJob = (prompt: string, action: Record<string, unknown> = {}) => ({ ...commandJob("auto-apply", []), action: { kind: "agent", prompt, ...action } });
const once = (argv: string[], at = "2026-01-01T09:00:00.000Z") => ({ ...commandJob("auto-apply", argv), schedule: { kind: "at", at } });
const signed = { signed: true };
const only = () => h.rows()[0]!;

describe("PERMPOL-08 a round already started keeps what it started with", () => {
  /** The person's job, at its hour, with the chat out of reach: the turn waits to be tried again. */
  async function waitingForRetry(): Promise<string> {
    const { id } = await h.call("POST", "", agentJob("old"), signed);
    h.tickAtNine();
    await h.tick();
    expect(h.prompts).toEqual(["old"]);
    return id;
  }

  test("ask: a prompt an agent rewrites between two tries is never sent", async () => {
    h.mode = "ask";
    const id = await waitingForRetry();
    expect((await h.call("PATCH", `/${id}`, { action: agentJob("new").action })).enabled).toBe(false);
    for (let i = 0; i < 4; i++) await h.tick(20);
    expect(h.prompts).toEqual(["old"]);
    expect(h.runs()).toMatchObject([{ status: "cancelled", reason: expect.stringContaining("rewritten") }]);
  });

  test("auto: the rewrite closes the round too, and the new prompt waits for its own hour", async () => {
    const id = await waitingForRetry();
    expect((await h.call("PATCH", `/${id}`, { action: agentJob("new").action })).enabled).toBe(true);
    await h.tick(20);
    expect([h.prompts, h.runs().map((run) => run.status)]).toEqual([["old"], ["cancelled"]]);
    h.tickAtNine();
    await h.tick();
    expect(h.prompts).toEqual(["old", "new"]);
  });

  test("the person's own rewrite leaves the round alone: its retry sends what it started with", async () => {
    const id = await waitingForRetry();
    expect((await h.call("PATCH", `/${id}`, { action: agentJob("new").action }, signed)).status).toBe(200);
    await h.tick(6);
    expect(h.prompts).toEqual(["old", "old"]);
  });

  test("a rename does not close it", async () => {
    const id = await waitingForRetry();
    await h.call("PATCH", `/${id}`, { name: "Renamed" });
    await h.tick(6);
    expect(h.prompts).toEqual(["old", "old"]);
  });
});

describe("PERSON-SIG-16 ask: no unsigned request ends in a run nobody approved", () => {
  beforeEach(() => { h.mode = "ask"; });
  const REWRITES: Array<[string, Record<string, unknown>]> = [
    ["the action", { action: commandJob("auto-apply", ["echo", "other"]).action }],
    ["the project it runs in", { projectId: "p-yolo" }],
    ["where the outcome goes", { deliver: { channel: "mail", chat: "someone@else.test" } }],
  ];

  test.each(REWRITES)("an agent's PATCH of %s on the person's job that is on leaves nothing to run", async (_what, change) => {
    const { id } = await h.call("POST", "", commandJob("auto-apply", ["echo", "hi"]), signed);
    expect(await h.call("PATCH", `/${id}`, change)).toMatchObject({ status: 200, enabled: false });
    expect(only()).toMatchObject({ enabled: 0, awaiting_owner: 1, next_run_at: null });
    expect((await h.call("POST", `/${id}/run`, {})).status).toBe(403);
    expect(h.tickAtNine()).toEqual([]);
    expect([await h.tick(), h.runs()]).toEqual([[], []]);
  });

  test.each([["an agent", {}], ["the person", signed]] as const)("POST /run by an agent on a job %s created off is refused", async (_who, creator) => {
    const { id } = await h.call("POST", "", { ...commandJob("auto-apply", ["echo", "hi"]), enabled: false }, creator);
    for (const body of [{}, { seen: await h.digestOf(id) }]) {
      expect(await h.call("POST", `/${id}/run`, body)).toMatchObject({ status: 403, code: "person_only" });
    }
    expect([await h.tick(), h.runs()]).toEqual([[], []]);
  });
});

describe("PERMPOL-08 the end of a trial is a start", () => {
  const END = { shadow: false, handoverReason: "the trial went well" };

  test.each(["ask", "auto"] as const)("%s: an agent cannot make a forbidden command real", async (mode) => {
    h.mode = mode;
    const { id } = await h.call("POST", "", { ...commandJob("review", FORBIDDEN), shadow: true }, signed);
    expect(await h.call("PATCH", `/${id}`, END, { headers: mode === "ask" ? INTERFACE_MARK : undefined })).toMatchObject({ status: 403, code: mode === "ask" ? "person_only" : "permission_refused" });
    expect((await h.call("PATCH", `/${id}`, END)).status).toBe(403);
    expect(only()).toMatchObject({ shadow: 1, enabled: 1 });
    expect(h.tickAtNine()).toEqual([]);
  });

  test("auto: a harmless one is judged first; the person ends the trial as before", async () => {
    const { id } = await h.call("POST", "", { ...commandJob("review", ["node", "a.js"]), shadow: true }, signed);
    expect((await h.call("PATCH", `/${id}`, END)).status).toBe(200);
    expect([h.asked.length, h.tickAtNine()]).toEqual([1, [["node", "a.js"]]]);
    h.build({ mode: "ask" });
    const own = await h.call("POST", "", { ...commandJob("ask", ["node", "b.js"]), shadow: true }, signed);
    expect((await h.call("PATCH", `/${own.id}`, END, signed)).status).toBe(200);
    expect(h.tickAtNine()).toEqual([["node", "b.js"]]);
  });
});

describe("PERSON-SIG-16 the signature covers what it switches on", () => {
  const REWRITE = { action: commandJob("auto-apply", ["echo", "other"]).action };

  test("a job rewritten while the person confirms is not switched on; read again, it is", async () => {
    h.mode = "ask";
    const { id } = await h.call("POST", "", commandJob("auto-apply", ["echo", "hi"]));
    const confirmed = await h.request("PATCH", `/${id}`, { enabled: true, seen: await h.digestOf(id) }, signed);
    expect((await h.call("PATCH", `/${id}`, REWRITE)).status).toBe(200);
    expect(await h.send(confirmed)).toMatchObject({ status: 409, code: "job_changed" });
    expect(only()).toMatchObject({ enabled: 0, awaiting_owner: 1 });
    expect((await h.call("PATCH", `/${id}`, { enabled: true }, signed)).enabled).toBe(true);
  });

  test("a new name, hour or delivery counts as a change", async () => {
    h.mode = "ask";
    const { id } = await h.call("POST", "", commandJob("auto-apply", ["echo", "hi"]));
    for (const change of [{ name: "Backup" }, { schedule: { kind: "cron", expr: "* * * * *", tz: "UTC" } }, { deliver: { to: "owner" } }]) {
      const seen = await h.digestOf(id);
      expect((await h.call("PATCH", `/${id}`, change)).status).toBe(200);
      expect((await h.call("PATCH", `/${id}`, { enabled: true, seen }, signed)).status).toBe(409);
    }
  });

  test("a signed start that names no version is refused: switch-on, run now, conversion into a card", async () => {
    h.mode = "ask";
    const { id } = await h.call("POST", "", agentJob("hi"));
    for (const [method, path, body] of [["PATCH", `/${id}`, { enabled: true }], ["POST", `/${id}/run`, {}], ["POST", `/${id}/convert-to-card`, { projectId: "p-review" }]] as const) {
      expect([path, (await h.send(await h.request(method, path, body, signed))).code]).toEqual([path, "job_changed"]);
    }
    expect(only()).toMatchObject({ enabled: 0, action_json: expect.stringContaining('"agent"') });
    expect((await h.send(await h.request("PATCH", `/${id}`, { enabled: false }, signed))).status).toBe(200);
  });
});

describe("PERSON-SIG-16 another hour is another approval", () => {
  const LATER = { schedule: { kind: "at", at: "2026-01-01T10:00:00.000Z" } };
  const doors: Array<[string, string, string, Record<string, unknown>]> = [["a change of the schedule", "PATCH", "", LATER], ["a postponement", "POST", "/postpone", { minutes: 60 }]];

  test.each(doors)("ask: %s by an agent takes the approval of a one-time job away; from the app it asks for the signature", async (_what, method, door, body) => {
    h.mode = "ask";
    const { id } = await h.call("POST", "", once(["echo", "hi"]), signed);
    expect(await h.call(method, `/${id}${door}`, body, { headers: INTERFACE_MARK })).toMatchObject({ status: 403, code: "person_only" });
    expect(only()).toMatchObject({ enabled: 1, next_run_at: "2026-01-01T09:00:00.000Z" });
    expect((await h.call(method, `/${id}${door}`, body)).enabled).toBe(false);
    expect(only()).toMatchObject({ enabled: 0, awaiting_owner: 1, next_run_at: null });
    expect(h.told).toEqual([id]);
    expect(await h.tick(80)).toEqual([]);
  });

  test.each(doors)("auto: %s is judged: a command the rules refuse keeps its hour, a harmless one moves", async (_what, method, door, body) => {
    const approved = await h.call("POST", "", once(FORBIDDEN), signed);
    expect(await h.call(method, `/${approved.id}${door}`, body)).toMatchObject({ status: 403, code: "permission_refused" });
    expect(only().next_run_at).toBe("2026-01-01T09:00:00.000Z");
    h.build();
    const harmless = await h.call("POST", "", once(["echo", "hi"]), signed);
    expect((await h.call(method, `/${harmless.id}${door}`, body)).enabled).toBe(true);
    expect(only()).toMatchObject({ enabled: 1, next_run_at: "2026-01-01T10:00:00.000Z" });
  });

  test("the person postpones with the signature, and moving one round of a recurring job stays open", async () => {
    h.mode = "ask";
    const { id } = await h.call("POST", "", once(["echo", "hi"]), signed);
    expect((await h.call("POST", `/${id}/postpone`, { minutes: 60 }, signed)).enabled).toBe(true);
    h.build({ mode: "ask" });
    const daily = await h.call("POST", "", commandJob("auto-apply", ["echo", "hi"]), signed);
    expect((await h.call("POST", `/${daily.id}/postpone`, { minutes: 30 })).enabled).toBe(true);
    expect(only()).toMatchObject({ next_run_at: "2026-01-01T09:30:00.000Z", schedule_json: expect.stringContaining("0 9 * * *") });
  });
});

describe("PERSON-SIG-16 with no key the click is the person", () => {
  beforeEach(() => h.dropKey());
  afterEach(async () => { await h.restoreKey(); });
  const click = { headers: INTERFACE_MARK };

  test("ask: the app changes a job that is on and it stays on; an agent takes its approval away", async () => {
    h.mode = "ask";
    const { id } = await h.call("POST", "", once(["echo", "hi"]), click);
    expect(await h.call("PATCH", `/${id}`, { schedule: { kind: "at", at: "2026-01-01T10:00:00.000Z" } }, click)).toMatchObject({ status: 200, enabled: true });
    expect((await h.call("PATCH", `/${id}`, { action: commandJob("auto-apply", ["echo", "other"]).action }, click)).enabled).toBe(true);
    expect((await h.call("PATCH", `/${id}`, { schedule: { kind: "at", at: "2026-01-01T11:00:00.000Z" } })).enabled).toBe(false);
    expect(only()).toMatchObject({ enabled: 0, awaiting_owner: 1 });
  });

  test("the click starts what the policy stops for an agent", async () => {
    expect(await h.call("POST", "", commandJob("ask", ["node", "a.js"]))).toMatchObject({ status: 201, enabled: false });
    expect(await h.call("POST", "", commandJob("ask", ["node", "b.js"]), click)).toMatchObject({ status: 201, enabled: true });
    expect(h.tickAtNine()).toEqual([["node", "b.js"]]);
  });
});

describe("PERSON-SIG-16 the jobs already off when who switched them off starts to be kept", () => {
  test("the migration gives them all to the person, and leaves the ones that are on", () => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE scheduled_jobs (id TEXT, enabled INTEGER)");
    db.run("INSERT INTO scheduled_jobs VALUES ('off', 0), ('on', 1)");
    db.run(readFileSync(join(import.meta.dir, "../db/migrations/20261224163314-scheduled-job-switched-off-by.sql"), "utf8"));
    expect(db.query("SELECT id, switched_off_by FROM scheduled_jobs ORDER BY id").all()).toEqual([{ id: "off", switched_off_by: "user" }, { id: "on", switched_off_by: null }]);
    db.close();
  });
});

describe("PERMPOL-08 a kept chat", () => {
  const strict = () => ({ headers: sessionHeaders(mintSessionToken(topicsHome(), "topic:strict"), "topic:strict") });
  /** The chat of the first round, then the one of the round after the rewrite. */
  async function chatsAround(rewrite: { headers?: Record<string, string> }): Promise<string[]> {
    const { id } = await h.call("POST", "", agentJob("old", { chatMode: "keep" }), signed);
    h.tickAtNine();
    h.closeRun(h.runs()[0]!.id);
    await h.call("PATCH", `/${id}`, { action: agentJob("new", { chatMode: "keep" }).action }, rewrite);
    h.tickAtNine();
    return h.runs().map((run) => run.process_ref!);
  }

  test("a rewrite by a chat that asks for everything opens a chat as strict, not the older looser one", async () => {
    const [before, after] = await chatsAround(strict());
    expect(after).not.toBe(before);
    const policyOf = (key: string) => (h.db.query("SELECT permission_policy AS p FROM topics WHERE session_key = ?").get(key) as { p: string | null }).p;
    expect([policyOf(before!), policyOf(after!)]).toEqual([null, "ask"]);
  });

  test("a rewrite no stricter than the chat keeps it", async () => {
    const [before, after] = await chatsAround({});
    expect(after).toBe(before!);
  });
});
