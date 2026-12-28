/**
 * THE REAL CHAT DOOR OF THE `agent` ACTION (R15 to R18, R20), over the real
 * chat route and the real `messages` table: what `agent-action.test.ts` proves
 * against a fake door, proved again where the door is the one the boot builds.
 * @covers SCHED-05
 */
import { chatRequest } from "../lib/chat-request-test-support";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { createChatRouter } from "../routes/chat";
import { onTurnStart } from "../providers/turn-end-registry";
import { noteResendCopy, recordResend } from "../lib/resend-count";
import { createAgentChatDoor } from "./agent-chat-door";
import { isInternalRequest } from "../lib/abort-cause";
import { createAgentAction, scheduledJobClientMessageId } from "./agent-action";
import { createScheduleEngine } from "./engine";
import { createJobsService, JobsError } from "./jobs-service";
import { addAgentJob, runsOf } from "./agent-test-support";
import type { AIProvider, StreamHandler } from "../providers/types";
import type { AppContext, Topic } from "../types";

const ROOT = testTmpDir("agent-chat-door");
const clock = { now: new Date("2026-12-01T10:00:00Z") };
const handlers: StreamHandler[] = [];
const archived: string[] = [];
let ctx: AppContext;
let chat: ReturnType<typeof createChatRouter>;
let chatCount = 0;
let engine: ReturnType<typeof createScheduleEngine>;
let action: ReturnType<typeof createAgentAction>;
let door: ReturnType<typeof createAgentChatDoor>;

const topic = (name: string): string => {
  const at = new Date().toISOString();
  const sessionKey = `topic:${name}`;
  ctx.saveSingleTopic({ id: `t-${name}`, name, slug: name, parentId: null, links: [], sessionKey, color: "", icon: "chat", createdAt: at, updatedAt: at, archived: false, provider: "topics" } as Topic);
  return sessionKey;
};

beforeAll(async () => {
  setupTestDataDir(join(ROOT, "data"));
  ctx = await createTestAppContext();
  (ctx as { broadcastToAll: (m: unknown) => void }).broadcastToAll = () => {};
  (ctx as { broadcastToTopicSubscribers: (id: string, m: unknown) => void }).broadcastToTopicSubscribers = () => {};
  const provider = {
    name: "topics", capabilities: new Set(["streaming"]), contextStrategy: "history-aware",
    get connected() { return true; },
    registerStreamHandler: (_sk: string, _rid: string | undefined, h: StreamHandler) => { handlers.push(h); },
    unregisterStreamHandler: () => {},
    sendChat: () => new Promise<{ runId?: string }>(() => {}),
    defaultModel: () => "fake-model", abort: async () => {}, start: () => {}, stop: () => {},
    complete: async () => ({ content: "" }),
  } as unknown as AIProvider;
  chat = createChatRouter(ctx, {
    resolveProvider: () => provider, detectLocalhostAutoNav: () => {}, bindTopicToProject: () => {}, resolveProjectRef: () => null,
    getProjectIdForTopic: () => null, getWorkspaceProjects: () => [], autoBindProject: () => {},
    watchSessionForSubagents: () => {}, updateUnreadCount: () => {},
    browserNavigatedTopics: new Set<string>(), WORKSPACE_DIR: join(ROOT, "ws"),
  } as never);
  door = createAgentChatDoor({
    db: ctx.db, route: chat,
    turnLive: (sessionKey) => !!ctx.isStreaming(sessionKey),
    createChat: () => topic(`job-chat-${++chatCount}`),
    archiveChat: (sessionKey) => { archived.push(sessionKey); },
  });
  const engineDoor = { closeIfOpen: (...args: Parameters<ReturnType<typeof createScheduleEngine>["closeIfOpen"]>) => engine.closeIfOpen(...args) };
  action = createAgentAction(ctx.db, engineDoor, { chat: door });
  engine = createScheduleEngine(ctx.db, { executors: { agent: action.executor }, now: () => clock.now });
  // Applying every migration to a fresh database can pass the default 5 s hook limit on a loaded machine.
}, 60_000);
// The folder can stay locked by the open database on Windows: a leftover in the temp dir is not a failure of the test.
afterAll(async () => { await cleanupTestDataDir(ROOT).catch(() => {}); });

/** Ends every turn the route opened, as the provider would at the end of its answer. */
async function endTurns(text: string, end: "end_turn" | "refusal" | "max_tokens" = "end_turn"): Promise<void> {
  for (const h of handlers.splice(0)) {
    if (text) h.onTextDelta(text, text);
    h.onDone({ result: text, turnEnd: { end } });
  }
  await Bun.sleep(80);
}

async function post(sessionKey: string, extra: Record<string, unknown>): Promise<void> {
  const url = new URL("http://topics.test/api/chat");
  const resp = (await chat(chatRequest(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionKey, messages: [{ role: "user", content: "go" }], ...extra }) }), url, url.pathname, "POST"))!;
  expect(resp.status).toBe(200);
  resp.body?.cancel().catch(() => {});
  await endTurns("done");
}

describe("the turn's mark", () => {
  test("a scheduled job's turn is not sent by a person, and a plain message is", async () => {
    const seen: boolean[] = [];
    const off = onTurnStart((_sk, _id, meta) => { seen.push(meta.byPerson); });
    try {
      await post(topic("by-person-job"), { scheduledJob: { jobId: "j", runId: "r" } });
      await post(topic("by-person-plain"), {});
    } finally { off(); }
    expect(seen).toEqual([false, true]);
  });
});

describe("one real turn per occurrence", () => {
  async function runJob(id: string, finalText: string, end: "end_turn" | "refusal" | "max_tokens" = "end_turn", patch: Parameters<typeof addAgentJob>[3] = {}) {
    addAgentJob(ctx.db, clock, id, patch);
    engine.tick();
    await Bun.sleep(150);
    const [run] = runsOf(ctx.db, id);
    expect(run!.status).toBe("running");
    // Two ticks and a sweep: still one row in the chat.
    engine.tick();
    action.executor.sweep?.(clock.now);
    await Bun.sleep(100);
    const sessionKey = run!.process_ref!;
    const rows = ctx.db.query("SELECT COUNT(*) AS n FROM messages WHERE session_key = ? AND role = 'user'").get(sessionKey) as { n: number };
    expect(rows.n).toBe(1);
    expect(door.turnOpen(sessionKey)).toBe(true);
    await endTurns(finalText, end);
    await action.idle();
    action.executor.sweep?.(clock.now);
    await action.idle();
    return { run: runsOf(ctx.db, id)[0]!, sessionKey };
  }

  test("closes ok with the final text on stdout_tail, NO_REPLY included", async () => {
    const { run } = await runJob("job-ok", "All checked.\nNO_REPLY");
    expect(run.status).toBe("ok");
    expect(run.stdout_tail).toContain("NO_REPLY");
  });

  test("AUTOMATION_FAILED on the first line closes in error and the text is still kept", async () => {
    const { run } = await runJob("job-failed", "AUTOMATION_FAILED the disk is full");
    expect(run.status).toBe("error");
    expect(run.stdout_tail).toContain("the disk is full");
  });

  describe("a turn the route ends with a warning is not a success", () => {
    const cases: Array<[string, string, "end_turn" | "refusal" | "max_tokens"]> = [
      ["refusal", "I cannot help.", "refusal"],
      ["max_tokens", "A long partial answer", "max_tokens"],
      ["empty", "", "end_turn"],
    ];
    for (const [name, text, end] of cases) {
      test(`${name} closes in error and an \`at\` job keeps its chat`, async () => {
        const { run, sessionKey } = await runJob(`job-warn-${name}`, text, end, { schedule: { kind: "at", at: clock.now.toISOString() } });
        expect(run.status).toBe("error");
        expect(archived).not.toContain(sessionKey);
      });
    }
  });
});

describe("a restart in the middle of the turn", () => {
  function row(sessionKey: string, role: "user" | "assistant", content: string, key?: string) {
    return ctx.appendLocalMessage(sessionKey, role, content, undefined, undefined, key);
  }

  test("a cut turn the resume has not picked up is in resume, not «no outcome»", () => {
    const sk = topic("cut-waiting");
    const key = scheduledJobClientMessageId("jc", "occ-1");
    row(sk, "user", "go", key);
    const a = row(sk, "assistant", "partial");
    ctx.db.run("UPDATE messages SET end_reason = 'cut-by-restart', latency_ms = NULL WHERE id = ?", [a.id]);
    expect(door.turnOpen(sk)).toBe(true);
    expect(door.finalText(sk, key)).toBeUndefined();
  });

  test("the resume's copy answers: the final text is the copy's, and no second turn is opened", () => {
    const sk = topic("cut-copied");
    const key = scheduledJobClientMessageId("jc", "occ-2");
    const first = row(sk, "user", "go", key);
    const a = row(sk, "assistant", "partial");
    ctx.db.run("UPDATE messages SET end_reason = 'cut-by-restart', latency_ms = NULL WHERE id = ?", [a.id]);
    recordResend(ctx.db, sk, { messageId: first.id, attempts: 1, freeProbes: 0 });
    const copy = row(sk, "user", "go");
    noteResendCopy(ctx.db, sk, first.id, copy.id);
    expect(door.finalText(sk, key)).toBeUndefined();
    row(sk, "assistant", "Resumed and finished.\nNO_REPLY");
    expect(door.turnOpen(sk)).toBe(false);
    expect(door.finalText(sk, key)).toBe("Resumed and finished.\nNO_REPLY");
    expect(door.sent(sk, key)).toBe(true);
  });

  test("a cut turn whose resends are spent closes without an outcome", () => {
    const sk = topic("cut-spent");
    const key = scheduledJobClientMessageId("jc", "occ-3");
    const first = row(sk, "user", "go", key);
    const a = row(sk, "assistant", "partial");
    ctx.db.run("UPDATE messages SET end_reason = 'cut-by-restart', latency_ms = NULL WHERE id = ?", [a.id]);
    recordResend(ctx.db, sk, { messageId: first.id, attempts: 99, freeProbes: 0 });
    expect(door.finalText(sk, key)).toBeNull();
  });
});

describe("R20 through the service", () => {
  test("deleting or disabling an agent job calls the archive of its chat; a refused kind is still refused", () => {
    const turnedOff: string[] = [];
    const jobs = createJobsService(ctx.db, { engine, now: () => clock.now, projectPath: () => null, onTurnedOff: (job) => { turnedOff.push(job.id); } });
    const a = jobs.create({ name: "a", schedule: { kind: "every", minutes: 10 }, action: { kind: "agent", prompt: "Say hi." } });
    const b = jobs.create({ name: "b", schedule: { kind: "every", minutes: 10 }, action: { kind: "agent", prompt: "Say hi.", chatMode: "keep" } });
    expect(a.action).toEqual({ kind: "agent", prompt: "Say hi.", chatMode: "fresh" });
    jobs.update(a.id, { enabled: false });
    jobs.remove(b.id);
    expect(turnedOff).toEqual([a.id, b.id]);
    expect(() => jobs.create({ name: "c", schedule: { kind: "every", minutes: 10 }, action: { kind: "agent", prompt: "  " } })).toThrow(JobsError);
    expect(() => jobs.create({ name: "d", schedule: { kind: "every", minutes: 10 }, action: { kind: "agent", prompt: "x", chatMode: "other" } })).toThrow(JobsError);
  });

  test("the action archives the last chat of a turned-off job through the door", () => {
    addAgentJob(ctx.db, clock, "job-archive");
    engine.tick();
    const run = runsOf(ctx.db, "job-archive")[0]!;
    action.turnedOff({ id: "job-archive", action: { kind: "agent" } } as never);
    expect(archived).toContain(run.process_ref!);
  });
});

describe("the duration cap stops the turn through the abort route", () => {
  test("it asks /api/chat/abort with a machine cause, never only the stream's controller", async () => {
    const seen: { pathname: string; method: string; body: { sessionKey: string; cause: string }; internal: boolean }[] = [];
    const stopper = createAgentChatDoor({
      db: ctx.db,
      route: async (req, _url, pathname, method) => {
        seen.push({ pathname, method, body: await req.clone().json(), internal: isInternalRequest(req) });
        return new Response("{}");
      },
      turnLive: () => false, createChat: () => "topic:x", archiveChat: () => {},
    });
    stopper.stopTurn("topic:stopped");
    await Bun.sleep(20);
    expect(seen).toEqual([{ pathname: "/api/chat/abort", method: "POST", body: { sessionKey: "topic:stopped", cause: "wall-clock" }, internal: true }]);
  });
});

test("a turn resumed on its own row is answered by the resend, not by the answer the restart cut", () => {
  const sessionKey = topic("resumed-on-its-row");
  const sent = ctx.appendLocalMessage(sessionKey, "user", "run it", undefined, undefined, "job-resumed");
  const cut = ctx.appendLocalMessage(sessionKey, "assistant", "half");
  const set = (id: string, endReason: string | null, blocks: unknown) =>
    ctx.db.prepare("UPDATE messages SET end_reason = ?, blocks = ?, latency_ms = 1 WHERE id = ?").run(endReason, JSON.stringify(blocks), id);
  set(cut.id, "cut-by-restart", [{ kind: "ripreso", attempt: 1 }]);
  recordResend(ctx.db, sessionKey, { messageId: sent.id, attempts: 1, freeProbes: 0 });
  noteResendCopy(ctx.db, sessionKey, sent.id, sent.id);
  // Traced and nothing written yet: not closed.
  expect(door.wasCut(sessionKey, "job-resumed")).toBe(true);
  const answer = ctx.appendLocalMessage(sessionKey, "assistant", "all done");
  set(answer.id, "done", [{ kind: "text", text: "all done" }]);
  expect(door.wasCut(sessionKey, "job-resumed")).toBe(false);
  expect(door.finalText(sessionKey, "job-resumed")).toBe("all done");
});
