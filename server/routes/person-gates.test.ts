/**
 * Every route reserved to the person, entered through the real route, with a key
 * registered (card 023cba88): the interface mark alone gets a 403, the app's
 * signature passes, and the direction that does NOT concede (switching off,
 * revoking, cancelling) stays open to everyone. Each case fails if the gate on
 * its route is taken away. The confirmation of a mail or a Google write is the
 * one that asks for a click and no signature.
 *
 * @covers PERSON-SIG-01
 * @covers PERSON-SIG-06
 * @covers PERSON-SIG-07
 * @covers PERSON-SIG-16
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import type { KeyObject } from "node:crypto";
import type { AppContext, RouteHandler } from "../types";
import { createChatMoveRoutes } from "./chat-move";
import { createToolResponseRoutes } from "./topics-tool-response";
import { _resetOutboundHolds, confirmOutbound, CONFIRM_LABEL, type ConfirmOutcome } from "../lib/outbound-gate";
import { createScheduledJobsRouter } from "./scheduled-jobs";
import { createTasksRouter } from "./tasks";
import { configureAttentionStore, resetAttentionStore } from "../attention/store";
import { createJobsService } from "../schedule/jobs-service";
import { createScheduledCardsService } from "../schedule/cards-service";
import { buildEngine, fakeRunner, migratedDb } from "../schedule/command-test-support";
import { hasMoveGrant, setMoveGrant } from "../lib/chat-move";
import { projectIdForPath } from "../services/tasks";
import { _resetRoutedAsks, pendingRoutedAsk, routeAskToTaskThread } from "../services/board-ask-routing";
import { cancelAsk, deliverAnswer } from "../lib/ask-user-bridge";
import { topicSessionKey } from "../services/agent-census";
import { clearTestKey, enrollTestKey, INTERFACE_MARK, personRequest } from "../lib/person-signature-test-support";
import { makeCtx, setCiPhaseMode } from "./tasks-test-support";

const DAEMON_TOKEN = { "x-daemon-token": "d".repeat(64) };
const REPO = "/repo";
const PID = projectIdForPath(REPO);
let key: KeyObject;

beforeEach(async () => { key = (await enrollTestKey()).privateKey; });
afterEach(() => { clearTestKey(); _resetRoutedAsks(); });

/** One request into a router, as the front door hands it over: signed with the app's key only when `signed`. */
async function enter(router: RouteHandler, method: string, target: string, opts: { body?: unknown; signed?: boolean; headers?: Record<string, string> } = {}): Promise<Response> {
  // What the app signs about an existing job names the version it read (PERSON-SIG-16).
  const job = opts.signed ? /^\/api\/scheduled-jobs\/[^/]+/.exec(target)?.[0] : undefined;
  const read = job && await router(new Request(`http://topics.test${job}`), new URL(`http://topics.test${job}`), job, "GET");
  const body = read ? { ...(opts.body as object | undefined), seen: ((await read.json()) as { contentDigest: string }).contentDigest } : opts.body;
  const req = await personRequest(method, target, { body, headers: opts.headers ?? INTERFACE_MARK, ...(opts.signed ? { key } : {}) });
  const url = new URL(req.url);
  return (await router(req, url, url.pathname, method))!;
}

describe("PERSON-SIG-06: letting a session move chats concedes, taking it back does not", () => {
  const db = () => migratedDb();
  const routes = (d: Database) => createChatMoveRoutes({
    db: d, json: (data: unknown, status = 200) => Response.json(data, { status }), readJSON: async (r: Request) => r.json(),
    matchRoute: (path: string, pattern: string) => { const m = path.match(new RegExp(`^${pattern.replace(":sessionKey", "([^/]+)")}$`)); return m ? { sessionKey: m[1]! } : null; },
  } as unknown as AppContext);
  const PATH = "/api/sessions/topic%3Acoord/move-grant";

  test("granted:true needs the signature; the mark alone and an agent are refused, the signed request passes", async () => {
    const d = db();
    d.run("CREATE TABLE IF NOT EXISTS chat_move_grants (session_key TEXT PRIMARY KEY, granted_by TEXT, granted_at TEXT)");
    const router = routes(d);
    const mark = await enter(router, "PUT", PATH, { body: { granted: true } });
    expect(mark.status).toBe(403);
    expect(((await mark.json()) as { code: string }).code).toBe("person_only");
    expect((await enter(router, "PUT", PATH, { body: { granted: true }, headers: { ...INTERFACE_MARK, ...DAEMON_TOKEN }, signed: true })).status).toBe(403);
    expect(hasMoveGrant(d, "topic:coord")).toBe(false);
    expect((await enter(router, "PUT", PATH, { body: { granted: true }, signed: true })).status).toBe(200);
    expect(hasMoveGrant(d, "topic:coord")).toBe(true);
  });

  test("granted:false is open: anyone can take a grant away, with no mark and no signature", async () => {
    const d = db();
    d.run("CREATE TABLE IF NOT EXISTS chat_move_grants (session_key TEXT PRIMARY KEY, granted_by TEXT, granted_at TEXT)");
    setMoveGrant(d, "topic:coord", true, "human");
    const res = await enter(routes(d), "PUT", PATH, { body: { granted: false }, headers: DAEMON_TOKEN });
    expect(res.status).toBe(200);
    expect(hasMoveGrant(d, "topic:coord")).toBe(false);
  });

  test("a signature made for another body does not carry over: granted:true signed as false is refused", async () => {
    const d = db();
    d.run("CREATE TABLE IF NOT EXISTS chat_move_grants (session_key TEXT PRIMARY KEY, granted_by TEXT, granted_at TEXT)");
    const req = await personRequest("PUT", PATH, { body: { granted: true }, headers: INTERFACE_MARK, key, sign: { signedBody: JSON.stringify({ granted: false }) } });
    const res = (await routes(d)(req, new URL(req.url), new URL(req.url).pathname, "PUT"))!;
    expect(res.status).toBe(403);
  });
});

describe("PERSON-SIG-06: a scheduled job is born off and is switched on by the person", () => {
  let db: Database;
  let router: RouteHandler;
  let mode: "ask" | "auto";
  let told: string[];
  beforeEach(() => {
    db = migratedDb();
    mode = "ask";
    told = [];
    const clock = { now: new Date("2026-01-01T08:50:00.000Z") };
    const built = buildEngine(db, fakeRunner().runner, clock);
    const jobs = createJobsService(db, { engine: built.engine, now: () => clock.now, projectPath: () => null, knownChoices: { agents: () => [] }, agentJobMode: () => mode, onPausedByAgent: (job) => told.push(job.id) });
    router = createScheduledJobsRouter({ db, json: (data: unknown, status = 200) => Response.json(data, { status }) } as unknown as AppContext, jobs, {
      pauseStarts() {}, resumeStarts() {}, isPaused: () => false, inFlight: () => 0,
    }, undefined, { reviewAsk: async () => "ALLOW\nnormal work" }) as RouteHandler;
  });
  const NEW_JOB = { name: "Daily", schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" }, action: { kind: "command", argv: ["echo", "hi"], cwd: "/work/dir" } };
  /** `signed`: the person's app; otherwise an agent. */
  const create = async (signed: boolean, extra: Record<string, unknown> = {}) =>
    (await (await enter(router, "POST", "/api/scheduled-jobs", { body: { ...NEW_JOB, ...extra }, signed, ...(signed ? {} : { headers: DAEMON_TOKEN }) })).json()) as { id: string; enabled: boolean };

  test("an agent's job is born off, even when it asks to be on; a signed one is on", async () => {
    const agent = await enter(router, "POST", "/api/scheduled-jobs", { body: { ...NEW_JOB, enabled: true }, headers: DAEMON_TOKEN });
    expect(agent.status).toBe(201);
    expect(((await agent.json()) as { enabled: boolean }).enabled).toBe(false);
    expect((await create(false, { enabled: false })).enabled).toBe(false);
    expect((await create(true)).enabled).toBe(true);
  });

  test("a running job created from a phone without the passkey answers person_only and creates nothing", async () => {
    for (const body of [NEW_JOB, { ...NEW_JOB, enabled: true }]) {
      const res = await enter(router, "POST", "/api/scheduled-jobs", { body, headers: { ...INTERFACE_MARK, cookie: "topics_device=phone" } });
      expect(res.status).toBe(403);
      expect(((await res.json()) as { code: string }).code).toBe("person_only");
    }
    const listed = (await (await enter(router, "GET", "/api/scheduled-jobs")).json()) as { jobs: unknown[] };
    expect(listed.jobs).toHaveLength(0);
  });

  test("PATCH enabled:true needs the signature; enabled:false and an edit that says nothing about it do not", async () => {
    const job = await create(false, { enabled: false });
    const patch = (body: unknown, signed = false) => enter(router, "PATCH", `/api/scheduled-jobs/${job.id}`, { body, signed });
    // From the app without the signature, and from an agent.
    expect((await patch({ enabled: true })).status).toBe(403);
    expect((await enter(router, "PATCH", `/api/scheduled-jobs/${job.id}`, { body: { enabled: true }, headers: DAEMON_TOKEN })).status).toBe(403);
    // An edit with no `enabled` leaves it as it was: off stays off.
    const renamed = await patch({ name: "Renamed" });
    expect(renamed.status).toBe(200);
    expect(((await renamed.json()) as { enabled: boolean }).enabled).toBe(false);
    const on = await patch({ enabled: true }, true);
    expect(on.status).toBe(200);
    expect(((await on.json()) as { enabled: boolean }).enabled).toBe(true);
    // Open direction: anyone switches a job off, and a later edit keeps it on or off as it was.
    const off = await enter(router, "PATCH", `/api/scheduled-jobs/${job.id}`, { body: { enabled: false }, headers: DAEMON_TOKEN });
    expect(((await off.json()) as { enabled: boolean }).enabled).toBe(false);
  });

  const waiting = (id: string) => (db.query("SELECT awaiting_owner FROM scheduled_jobs WHERE id = ?").get(id) as { awaiting_owner: number }).awaiting_owner;

  test("with ask, an unsigned job asked on waits for the owner and they are told; one asked off does not", async () => {
    const asked = await create(false, { createdBy: "jarvis-channels" });
    expect(waiting(asked.id)).toBe(1);
    expect(told).toEqual([asked.id]);
    const off = await create(false, { createdBy: "jarvis-channels", enabled: false });
    expect(waiting(off.id)).toBe(0);
    expect(told).toEqual([asked.id]);
    // The person's signature is the answer it waited for.
    expect((await enter(router, "PATCH", `/api/scheduled-jobs/${asked.id}`, { body: { enabled: true }, signed: true })).status).toBe(200);
    expect(waiting(asked.id)).toBe(0);
  });

  const OTHER = { kind: "command", argv: ["echo", "other"], cwd: "/work/dir" };
  const onDisk = (id: string) => db.query("SELECT enabled, awaiting_owner, next_run_at, action_json FROM scheduled_jobs WHERE id = ?").get(id) as { enabled: number; awaiting_owner: number; next_run_at: string | null; action_json: string };

  test("with ask, an unsigned change of what an approved job runs, when or where takes the approval away", async () => {
    const changes = [{ action: OTHER }, { schedule: { kind: "cron", expr: "*/5 * * * *", tz: "UTC" } }, { deliver: { to: "owner" } }];
    for (const change of changes) {
      const job = await create(true);
      told = [];
      expect((await enter(router, "PATCH", `/api/scheduled-jobs/${job.id}`, { body: change, headers: DAEMON_TOKEN })).status).toBe(200);
      expect(onDisk(job.id)).toMatchObject({ enabled: 0, awaiting_owner: 1, next_run_at: null });
      expect(told).toEqual([job.id]);
      expect((await enter(router, "POST", `/api/scheduled-jobs/${job.id}/run`, { headers: DAEMON_TOKEN })).status).not.toBe(202);
    }
  });

  test("the approval stays for a signed change, a rename, the same content sent again, and with auto", async () => {
    const job = await create(true);
    const patch = (body: unknown) => enter(router, "PATCH", `/api/scheduled-jobs/${job.id}`, { body, headers: DAEMON_TOKEN });
    expect((await patch({ ...NEW_JOB, name: "Renamed" })).status).toBe(200);
    expect(onDisk(job.id)).toMatchObject({ enabled: 1, awaiting_owner: 0 });
    // From the app: unsigned it is refused and nothing moves, so the app signs and sends it again.
    const first = await enter(router, "PATCH", `/api/scheduled-jobs/${job.id}`, { body: { action: OTHER } });
    expect([first.status, ((await first.json()) as { code: string }).code]).toEqual([403, "person_only"]);
    expect(onDisk(job.id).action_json).not.toContain("other");
    expect((await enter(router, "PATCH", `/api/scheduled-jobs/${job.id}`, { body: { action: OTHER }, signed: true })).status).toBe(200);
    expect(onDisk(job.id)).toMatchObject({ enabled: 1, awaiting_owner: 0 });
    mode = "auto";
    expect((await patch({ action: NEW_JOB.action })).status).toBe(200);
    expect(onDisk(job.id)).toMatchObject({ enabled: 1, awaiting_owner: 0 });
  });

  test("with ask, a one-time job created off is not run by an unsigned request", async () => {
    const job = await create(false, { enabled: false, schedule: { kind: "at", at: "2026-01-02T09:00:00.000Z" } });
    const run = (signed: boolean) => enter(router, "POST", `/api/scheduled-jobs/${job.id}/run`, { signed, headers: signed ? INTERFACE_MARK : DAEMON_TOKEN });
    expect((await run(false)).status).toBe(403);
    expect(db.query("SELECT COUNT(*) AS n FROM scheduled_job_runs WHERE job_id = ?").get(job.id)).toEqual({ n: 0 });
    expect((await run(true)).status).toBe(202);
  });

  /** The three askers of PERSON-SIG-16 on one job: what each gets from a change, a run and a deletion. */
  const ask = (method: string, path: string, body: unknown, who: "key" | "app" | "agent") =>
    enter(router, method, `/api/scheduled-jobs${path}`, { body, signed: who === "key", ...(who === "agent" ? { headers: DAEMON_TOKEN } : {}) });
  const later = { kind: "at", at: "2026-01-02T09:00:00.000Z" };
  const actions: Array<[string, (id: string) => [string, string, unknown]]> = [
    ["a new command", (id) => ["PATCH", `/${id}`, { action: OTHER }]],
    ["a new hour", (id) => ["PATCH", `/${id}`, { schedule: { kind: "cron", expr: "*/5 * * * *", tz: "UTC" } }]],
    ["a new delivery", (id) => ["PATCH", `/${id}`, { deliver: { to: "owner" } }]],
  ];

  test.each(actions)("%s on a job that is on: signed with a key, a click without one, never an agent's approval", async (_what, request) => {
    const job = await create(true);
    expect((await ask(...request(job.id), "app")).status).toBe(403);
    expect(onDisk(job.id)).toMatchObject({ enabled: 1, awaiting_owner: 0 });
    expect((await ask(...request(job.id), "key")).status).toBe(200);
    expect(onDisk(job.id)).toMatchObject({ enabled: 1, awaiting_owner: 0 });
    clearTestKey();
    const other = await create(false, { enabled: false });
    expect((await ask("PATCH", `/${other.id}`, { enabled: true }, "app")).status).toBe(200);
    expect((await ask(...request(other.id), "app")).status).toBe(200);
    expect(onDisk(other.id)).toMatchObject({ enabled: 1, awaiting_owner: 0 });
    await ask(...request(other.id).slice(0, 2) as [string, string], { name: "Daily", action: NEW_JOB.action, schedule: NEW_JOB.schedule, deliver: null }, "agent");
    expect(onDisk(other.id)).toMatchObject({ enabled: 0, awaiting_owner: 1 });
  });

  test("with no key the click creates, switches on, postpones a one-time job and runs one that is off; an agent does none", async () => {
    clearTestKey();
    const on = await ask("POST", "", { ...NEW_JOB, schedule: later }, "app");
    const job = (await on.json()) as { id: string; enabled: boolean };
    expect(job.enabled).toBe(true);
    expect((await ask("POST", `/${job.id}/postpone`, { minutes: 60 }, "app")).status).toBe(200);
    expect(onDisk(job.id)).toMatchObject({ enabled: 1, next_run_at: "2026-01-02T10:00:00.000Z" });
    expect((await ask("PATCH", `/${job.id}`, { enabled: false }, "app")).status).toBe(200);
    expect((await ask("POST", `/${job.id}/run`, {}, "agent")).status).toBe(403);
    expect((await ask("POST", `/${job.id}/run`, {}, "app")).status).toBe(202);
    expect((await create(false)).enabled).toBe(false);
  });

  test("with a key the app's unsigned creation, run and deletion are refused, so the app signs them", async () => {
    const refused = await ask("POST", "", NEW_JOB, "app");
    expect([refused.status, ((await refused.json()) as { code: string }).code]).toEqual([403, "person_only"]);
    expect(db.query("SELECT COUNT(*) AS n FROM scheduled_jobs").get()).toEqual({ n: 0 });
    const job = await create(true, { enabled: false });
    expect((await ask("POST", `/${job.id}/run`, {}, "app")).status).toBe(403);
    expect((await ask("DELETE", `/${job.id}`, undefined, "app")).status).toBe(403);
  });

  const gone = (id: string) => (db.query("SELECT deleted_at FROM scheduled_jobs WHERE id = ?").get(id) as { deleted_at: string | null }).deleted_at !== null;

  test.each(["ask", "auto"] as const)("%s: a job the person switched off is deleted by the person only", async (choice) => {
    mode = choice;
    for (const who of ["key", "app"] as const) {
      if (who === "app") clearTestKey();
      const job = await create(true);
      expect((await ask("PATCH", `/${job.id}`, { enabled: false }, who)).status).toBe(200);
      expect((await ask("DELETE", `/${job.id}`, undefined, "agent")).status).toBe(403);
      expect(gone(job.id)).toBe(false);
      expect((await ask("DELETE", `/${job.id}`, undefined, who)).status).toBe(200);
      expect(gone(job.id)).toBe(true);
    }
  });

  test("an agent still deletes a job that is on, or that it switched off itself", async () => {
    mode = "auto";
    const running = await create(false);
    expect((await ask("DELETE", `/${running.id}`, undefined, "agent")).status).toBe(200);
    const paused = await create(false);
    await ask("PATCH", `/${paused.id}`, { enabled: false }, "agent");
    expect((await ask("DELETE", `/${paused.id}`, undefined, "agent")).status).toBe(200);
  });

  test("the body cannot declare itself signed", async () => {
    expect((await create(false, { signed: true, caller: { signed: true } })).enabled).toBe(false);
  });

  test("with auto, an unsigned job starts as asked, with a delivery too", async () => {
    mode = "auto";
    for (const extra of [{}, { enabled: true }, { deliver: { to: "owner" } }]) {
      const job = await create(false, { createdBy: "jarvis-channels", ...extra });
      expect(job.enabled).toBe(true);
      expect(waiting(job.id)).toBe(0);
    }
    expect((await create(false, { enabled: false })).enabled).toBe(false);
    expect(told).toEqual([]);
  });

  test("with auto, an unsigned PATCH turns a job on, a waiting one included, and never a scheduled card", async () => {
    const job = await create(false);
    mode = "auto";
    const patch = (id: string) => enter(router, "PATCH", `/api/scheduled-jobs/${id}`, { body: { enabled: true }, headers: DAEMON_TOKEN });
    const on = await patch(job.id);
    expect(on.status).toBe(200);
    expect(((await on.json()) as { enabled: boolean }).enabled).toBe(true);
    expect(waiting(job.id)).toBe(0);

    const card = createScheduledCardsService(db).create({ projectId: PID, text: "Weekly report", status: "todo", labels: [], cron: "0 9 * * 1", timeZone: "UTC", enabled: false });
    expect((await patch(card.id)).status).toBe(403);
    expect((db.query("SELECT enabled FROM scheduled_jobs WHERE id = ?").get(card.id) as { enabled: number }).enabled).toBe(0);
  });
});

describe("PERSON-SIG-01: a mail or a Google write is confirmed with one click, key registered and no signature", () => {
  afterEach(() => { _resetOutboundHolds(); });

  /** The send gate waiting on a chat panel, and the real route that answers it. */
  function waitingSend(toolName: string, session: string) {
    const row = { id: "row-send", tool_calls: JSON.stringify([{ id: "tool-send", name: toolName, status: "running" }]), blocks: null };
    const db = migratedDb();
    const ctx = {
      db: {
        prepare: (sql: string) => (sql.includes("FROM messages") ? { get: () => undefined, all: () => [row] } : db.prepare(sql)),
        query: (sql: string) => db.query(sql),
        transaction: (fn: () => void) => db.transaction(fn),
      },
      loadActiveThread: () => [{ id: row.id }],
      json: (data: unknown, status = 200) => Response.json(data, { status }),
      errorResponse: (status: number, error: string) => Response.json({ error }, { status }),
      readJSON: async (r: Request) => r.json(),
      broadcastToAll: () => {},
      getTopicBySessionKey: () => undefined,
      updateToolCallFields: () => {},
    } as unknown as AppContext;
    const route = createToolResponseRoutes(ctx, { resolveProvider: () => ({}) as never, answerRelay: { enqueue: () => {} } as never });
    let outcome: ConfirmOutcome | null = null;
    const gate = confirmOutbound(
      { db: ctx.db as never, comment: () => null, deliver: (k, a) => deliverAnswer(k, a), lastToolRow: () => row, paint: () => {} },
      { sessionKey: session, toolName, summary: "Preventivo -> cliente@esempio.test", digest: "d1", legMs: 3_000 } as never,
    ).then((o) => (outcome = o));
    const click = (headers: Record<string, string>) => enter(route, "POST", "/api/chat/tool-response", {
      body: { sessionKey: session, toolCallId: "tool-send", response: { kind: "questions", answers: { "outbound:d1": CONFIRM_LABEL } } },
      headers,
    });
    return { click, gate, outcome: () => outcome };
  }

  for (const [what, toolName] of [["a mail", "mcp__topics__send_mail"], ["a Google write", "mcp__topics__google_call"]] as const) {
    test(`${what}: nothing leaves before the click or on an agent's, the interface click sends it unsigned`, async () => {
      const session = `chat:send-${toolName}`;
      const send = waitingSend(toolName, session);
      try {
        await Bun.sleep(20);
        expect(send.outcome()).toBeNull();
        expect((await send.click({ ...INTERFACE_MARK, ...DAEMON_TOKEN })).status).toBe(403);
        expect((await send.click({})).status).toBe(403);
        await Bun.sleep(20);
        expect(send.outcome()).toBeNull();
        expect((await send.click(INTERFACE_MARK)).status).toBe(200);
        expect((await send.gate).state).toBe("granted");
      } finally { cancelAsk(session, "end of test"); await send.gate; }
    });
  }
});

describe("PERSON-SIG-06: the board's reserved controls", () => {
  let db: Database;
  let router: RouteHandler;
  beforeEach(() => {
    db = setCiPhaseMode(migratedDb(), "before");
    db.run("ALTER TABLE board_settings ADD COLUMN delegate_sight_ok INTEGER NOT NULL DEFAULT 0"); // the shared test table predates this column
    router = createTasksRouter(makeCtx(db, []), undefined, { listProjectDirs: () => [REPO], scheduledCards: createScheduledCardsService(db) } as never) as RouteHandler;
  });
  const CARD = { text: "Weekly report", status: "todo", labels: [], cron: "0 9 * * 1", timeZone: "UTC" };
  const enabledOf = (id: string) => (db.prepare("SELECT enabled FROM scheduled_jobs WHERE id = ?").get(id) as { enabled: number }).enabled;
  const scheduled = async (signed: boolean) => (await (await enter(router, "POST", `/api/boards/${PID}/scheduled-cards`, { body: CARD, signed })).json()) as { id: string; enabled: boolean };

  test("a scheduled card created without the app's signature is off; signed it is on", async () => {
    const off = await scheduled(false);
    expect(off.enabled).toBe(false);
    expect(enabledOf(off.id)).toBe(0);
    expect((await scheduled(true)).enabled).toBe(true);
  });

  test("a scheduled card created without a signature is waiting and rings the bell; signing it ends the wait", async () => {
    const rows: Array<{ title: string; groupKey?: string | null }> = [];
    configureAttentionStore({ db: () => null, recordRow: (input) => { rows.push(input); return null; } }, { fresh: true });
    try {
      const waitingOf = async () => ((await (await enter(router, "GET", `/api/boards/${PID}/scheduled-cards`)).json()) as { schedules: Array<{ id: string; awaitingOwner: boolean }> }).schedules;
      const off = await scheduled(false);
      expect(await waitingOf()).toMatchObject([{ id: off.id, awaitingOwner: true }]);
      expect(rows).toMatchObject([{ title: `The scheduled card "${CARD.text}" is waiting for your signature`, groupKey: `job:${off.id}` }]);
      const patch = (body: unknown, signed = false) => enter(router, "PATCH", `/api/boards/${PID}/scheduled-cards/${off.id}`, { body, signed });
      // An unsigned edit or switch-off does not end the wait.
      await patch({ ...CARD, text: "Edited" });
      await patch({ enabled: false });
      expect(await waitingOf()).toMatchObject([{ awaitingOwner: true }]);
      await patch({ enabled: true }, true);
      expect(await waitingOf()).toMatchObject([{ awaitingOwner: false }]);
      // Born signed: nothing waits and nothing is said.
      const on = await scheduled(true);
      expect((await waitingOf()).find((c) => c.id === on.id)?.awaitingOwner).toBe(false);
      expect(rows).toHaveLength(1);
    } finally {
      resetAttentionStore();
      configureAttentionStore({}, { fresh: true });
    }
  });

  test("a scheduled card: enabled:true needs the signature, and an edit that omits `enabled` never switches it on", async () => {
    const card = await scheduled(false);
    const patch = (body: unknown, signed = false) => enter(router, "PATCH", `/api/boards/${PID}/scheduled-cards/${card.id}`, { body, signed });
    expect((await patch({ enabled: true })).status).toBe(403);
    expect(enabledOf(card.id)).toBe(0);
    expect((await patch({ ...CARD, text: "Weekly report, edited" })).status).toBe(200);
    expect(enabledOf(card.id)).toBe(0);
    expect((await patch({ enabled: true }, true)).status).toBe(200);
    expect(enabledOf(card.id)).toBe(1);
    // An edit of a card that is on keeps it on; switching off is open.
    expect((await patch({ ...CARD, text: "Edited again" })).status).toBe(200);
    expect(enabledOf(card.id)).toBe(1);
    expect((await enter(router, "PATCH", `/api/boards/${PID}/scheduled-cards/${card.id}`, { body: { enabled: false }, headers: DAEMON_TOKEN })).status).toBe(200);
    expect(enabledOf(card.id)).toBe(0);
  });

  test("delegateSightOk: true needs the signature, false is open", async () => {
    const created = await (await enter(router, "POST", `/api/boards/${PID}/tasks`, { body: { text: "feature" } })).json() as { projectId: string };
    const settings = `/api/boards/${created.projectId}/settings`;
    expect((await enter(router, "PATCH", settings, { body: { delegateSightOk: true } })).status).toBe(403);
    const on = await enter(router, "PATCH", settings, { body: { delegateSightOk: true }, signed: true });
    if (on.status !== 200) console.log("DEBUG", await on.text());
    expect(on.status).toBe(200);
    expect((await enter(router, "PATCH", settings, { body: { delegateSightOk: false }, headers: DAEMON_TOKEN })).status).not.toBe(403);
    expect(((await (await enter(router, "GET", settings)).json()) as { delegateSightOk: boolean }).delegateSightOk).toBe(false);
  });

  /** A card bound to a task in the given column, and the comments route of its board. */
  async function cardIn(status: string) {
    const task = await (await enter(router, "POST", `/api/boards/${PID}/tasks`, { body: { text: "feature" } })).json() as { id: string };
    db.run("UPDATE tasks SET status = ?, review_at = '2026-12-15T00:00:00.000Z' WHERE id = ?", [status, task.id]);
    const comment = (content: string, signed: boolean, extra: Record<string, unknown> = {}) =>
      enter(router, "POST", `/api/boards/${PID}/tasks/${task.id}/comments`, { body: { content, ...extra }, signed });
    const saved = (content: string) => !!db.prepare("SELECT 1 FROM task_comments WHERE task_id = ? AND content = ?").get(task.id, content);
    return { id: task.id, comment, saved };
  }

  test("the sight-ok: an ok on a card in review asks for no signature; the same word on a card not in review is a plain comment", async () => {
    const review = await cardIn("review");
    expect((await review.comment("ok", false)).status).not.toBe(403);
    expect(review.saved("ok")).toBe(true);

    const working = await cardIn("in_progress");
    expect((await working.comment("ok", false)).status).toBe(201);
    expect(working.saved("ok")).toBe(true);
  });

  describe("the confirmation of a send, answered in the card's thread", () => {
    /** An open routed question offering the confirm word, as the outbound gate writes it. */
    async function openConfirmation() {
      db.run("INSERT INTO topics (id) VALUES ('top-ask')");
      const task = await (await enter(router, "POST", `/api/boards/${PID}/tasks`, { body: { text: "con conferma", status: "in_progress" } })).json() as { id: string };
      db.prepare("UPDATE tasks SET assigned_topic_id = 'top-ask' WHERE id = ?").run(task.id);
      const deps = {
        db,
        comment: (a: { taskId: string; content: string }) => {
          const id = `q-${Math.random().toString(16).slice(2, 10)}`;
          db.prepare("INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES (?, ?, 'agent:top-ask', ?, 'comment', ?)").run(id, a.taskId, a.content, new Date().toISOString());
          return id;
        },
        // Only builds the question in the registry: the route answers through its own `deliver`.
        deliver: () => true,
      };
      const session = topicSessionKey("top-ask");
      const ask = routeAskToTaskThread(deps, { sessionKey: session, questions: [{ key: "outbound:aaa", question: "Preventivo -> cliente@esempio.test. Confermi?", options: ["Conferma", "Annulla"] }] })!;
      return { id: task.id, askId: ask.askId ?? "", session };
    }
    const reply = (id: string, content: string, askId: string, signed: boolean) =>
      enter(router, "POST", `/api/boards/${PID}/tasks/${id}/comments`, { body: { content, answerTo: askId }, signed });

    test("Conferma from the interface is delivered with no signature; before it, and from an agent, the question stays open", async () => {
      const q = await openConfirmation();
      try {
        expect(pendingRoutedAsk(q.id)?.askId).toBe(q.askId);
        const agent = await enter(router, "POST", `/api/boards/${PID}/tasks/${q.id}/comments`, {
          body: { content: "Conferma", answerTo: q.askId }, headers: { ...INTERFACE_MARK, ...DAEMON_TOKEN },
        });
        expect(((await agent.json()) as { delivery: string }).delivery).toBe("note");
        expect(pendingRoutedAsk(q.id)?.askId).toBe(q.askId);
        const person = await (await reply(q.id, "Conferma", q.askId, false)).json() as { delivery: string };
        expect(person.delivery).toBe("answered");
        expect(pendingRoutedAsk(q.id)).toBeNull();
      } finally { cancelAsk(q.session, "end of test"); }
    });

    test("Annulla is open to everyone: it is delivered with no signature", async () => {
      const q = await openConfirmation();
      try {
        const res = await (await reply(q.id, "Annulla", q.askId, false)).json() as { delivery: string };
        expect(res.delivery).toBe("answered");
        expect(pendingRoutedAsk(q.id)).toBeNull();
      } finally { cancelAsk(q.session, "end of test"); }
    });
  });
});
