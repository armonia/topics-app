/**
 * @covers SUBAGENT-37, SUBAGENT-39
 * A real native child, spawned and driven through `spawnNativeChild`: the
 * chat route is a stub that writes the child's rows the way the engine does.
 * Proves the ledger row written by `reportTurn` and the ceiling's stop with the
 * notice that reaches the parent chat (card df4e63d5).
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { closeDatabase, getDatabase, initDatabase } from "../../scripts/lib/db/db";
import { recordTurnEnd, recordTurnStart } from "../providers/turn-end-registry";
import { configureNativeSubagents, _resetNativeSubagents, spawnNativeChild } from "./native-subagents";
import { configureSubagentRuntime } from "./subagent-runtime";
import type { StoredMessage } from "../types";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 4000): Promise<void> {
  const t0 = Date.now();
  while (!cond() && Date.now() - t0 < ms) await sleep(10);
}

let root = "";
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "subagent-flow-"));
  initDatabase(resolve(import.meta.dir, "../.."), root);
});
afterAll(() => { try { closeDatabase(); } catch { /* not opened */ } rmSync(root, { recursive: true, force: true }); });
afterEach(() => {
  configureNativeSubagents(null);
  _resetNativeSubagents();
  delete process.env.TOPICS_SUBAGENT_CAP_USD;
});

/** What the engine leaves for a turn: the user row, then one assistant row that cost `cents`. */
function engineTurn(sessionKey: string, turnId: string, text: string, cents: number, log: StoredMessage[]): void {
  const db = getDatabase();
  const now = new Date().toISOString();
  log.push({ id: turnId, role: "user", content: text, timestamp: now } as StoredMessage);
  const row = { id: `${turnId}-a`, role: "assistant", content: "done", timestamp: now, usagePromptTokens: 1000, usageCompletionTokens: 100, cacheReadTokens: 800, costCents: cents } as StoredMessage;
  log.push(row);
  db.query("INSERT INTO messages (id, session_key, role, content, timestamp, cost_cents, usage_prompt_tokens, usage_completion_tokens) VALUES (?, ?, 'assistant', 'done', ?, ?, 1000, 100)")
    .run(row.id, sessionKey, now, cents);
}

interface Wired { notices: Array<{ childId: string; outcome: { status: string; reason?: { code: string; detail?: string } }; stoppedByParent?: boolean }>; finish(end: "end_turn" | "cancelled"): void; chatCalls(): number; wake(sessionKey: string, cents: number): void; aborts(): number }

function wire(opts: { cents: number; waiting?: () => boolean }): Wired {
  const log: StoredMessage[] = [];
  const notices: Wired["notices"] = [];
  let release: (() => void) | null = null;
  let chatCalls = 0;
  let aborts = 0;
  let wakeOpen = false;
  let current: { sessionKey: string; turnId: string } | null = null;
  const topics = new Map<string, unknown>();
  configureSubagentRuntime({
    liveChildren: () => [], adoptTranscriptId: () => {}, readLines: async () => null, branchOf: () => null,
    park: () => false, broadcast: () => {},
    handler: () => (info) => { notices.push(info as never); },
  });
  const finish = (end: "end_turn" | "cancelled") => {
    if (!current) return;
    recordTurnEnd(current.sessionKey, end === "end_turn" ? { end: "end_turn", turnId: current.turnId } : { end: "cancelled", cause: "user", turnId: current.turnId });
    wakeOpen = false;
    release?.();
  };
  configureNativeSubagents({
    route: async (req, _url, pathname) => {
      if (pathname === "/api/chat/abort") { aborts += 1; finish("cancelled"); return new Response("{}", { status: 200 }); }
      chatCalls += 1;
      const body = await req.json() as { sessionKey: string; messages: Array<{ content: string }>; clientMessageId: string };
      const turnId = body.clientMessageId;
      current = { sessionKey: body.sessionKey, turnId };
      recordTurnStart(body.sessionKey, turnId, { byPerson: false, key: body.clientMessageId });
      engineTurn(body.sessionKey, turnId, body.messages[0]!.content, opts.cents, log);
      const gate = new Promise<void>((r) => { release = r; });
      return new Response(new ReadableStream({ async start(c) { await gate; c.close(); } }), { status: 200 });
    },
    isBusy: () => wakeOpen,
    getTopicBySessionKey: (k) => (topics.get(k) as never) ?? null,
    saveTopic: (t) => { topics.set((t as { sessionKey: string }).sessionKey, t); },
    loadMessages: () => log,
    engineReady: () => true,
    spendWatchMs: 20,
    waitPollMs: 10_000,
    backgroundWork: () => opts.waiting?.() === true,
    log: () => {},
  });
  /** A turn the chat opens by itself (a finished command wakes the child): no route call, no driver. */
  const wake = (sessionKey: string, cents: number) => {
    const turnId = `wake-${crypto.randomUUID()}`;
    current = { sessionKey, turnId };
    wakeOpen = true;
    recordTurnStart(sessionKey, turnId, { byPerson: false, key: null });
    engineTurn(sessionKey, turnId, "wake", cents, log);
  };
  return { notices, finish, chatCalls: () => chatCalls, wake, aborts: () => aborts };
}

const spawn = (id: string, cwd: string) => spawnNativeChild({
  id, parentSessionKey: "topic:parent-chat", name: id, prompt: "work", cwd, parentTopic: null, projectPath: null, worktreeId: null,
  branch: null, model: "claude-sonnet-5-5", effort: null, agentType: null, instructions: null, tools: null, promptSnippet: "work",
});

describe("a native child, spawned and driven for real", () => {
  test("its finished turn files a usage row under its cwd, and the parent is told", async () => {
    const w = wire({ cents: 120 });
    const { sessionKey } = spawn("flow-ledger-child", "/work/darkroom");
    await sleep(50);
    w.finish("end_turn");
    await until(() => w.notices.length > 0);
    const rows = getDatabase().query("SELECT * FROM usage_records WHERE session_key = ?").all(sessionKey) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ project_path: "/work/darkroom", purpose: "subagent", measured: 1 });
    expect(w.notices[0]!.outcome.status).toBe("completed");
  });

  test("past a low ceiling the child is stopped and the parent chat hears why", async () => {
    process.env.TOPICS_SUBAGENT_CAP_USD = "0.5";
    const w = wire({ cents: 300 });
    spawn("flow-cap-child", "/work/darkroom");
    await until(() => w.notices.length > 0);
    expect(w.notices).toHaveLength(1);
    expect(w.notices[0]!.outcome).toMatchObject({ status: "failed", reason: { code: "api-error" } });
    expect(w.notices[0]!.outcome.reason?.detail).toContain("sub-agent ceiling");
    expect(w.notices[0]!.stoppedByParent).toBeUndefined();
  });

  test("a turn the child's chat opens by itself is stopped when it passes the ceiling, not at its end", async () => {
    process.env.TOPICS_SUBAGENT_CAP_USD = "2";
    let waiting = true;
    const w = wire({ cents: 50, waiting: () => waiting });
    // A command the child left running: its first turn ends and the child waits, to be woken.
    const { sessionKey } = spawn("flow-wake-child", "/work/darkroom");
    await sleep(50);
    w.finish("end_turn");
    await until(() => w.notices.length > 0);
    expect(w.notices[0]!.outcome.status).toBe("completed");
    waiting = false;
    // The wake turn: nobody drives it, and it spends past the ceiling while still open.
    w.wake(sessionKey, 300);
    await until(() => w.notices.length > 1, 2000);
    expect(w.aborts()).toBe(1);
    expect(w.notices[1]!.outcome).toMatchObject({ status: "failed", reason: { code: "api-error" } });
    expect(w.notices[1]!.outcome.reason?.detail).toContain("sub-agent ceiling");
  });

  test("a chat whose children spent its ceiling starts no other one: the result is failed and the engine is never called", async () => {
    process.env.TOPICS_SUBAGENT_PARENT_CAP_USD = "1";
    try {
      const db = getDatabase();
      db.query("INSERT INTO subagents (id, parent_session_key, name, cwd, created_at, runtime, session_key, state) VALUES ('spent-sib', 'topic:parent-chat', 'sib', '/p', ?, 'topics', 'topic:spentsib', 'retired')").run(new Date().toISOString());
      db.query("INSERT INTO messages (id, session_key, role, content, timestamp, cost_cents) VALUES (?, 'topic:spentsib', 'assistant', 'x', ?, 500)").run(crypto.randomUUID(), new Date().toISOString());
      const w = wire({ cents: 10 });
      spawn("flow-refused-child", "/work/darkroom");
      await until(() => w.notices.length > 0);
      expect(w.notices[0]!.outcome.status).toBe("failed");
      expect(JSON.stringify(w.notices[0]!.outcome)).toContain("parent chat");
      expect(w.chatCalls()).toBe(0);
    } finally {
      delete process.env.TOPICS_SUBAGENT_PARENT_CAP_USD;
    }
  });
});
