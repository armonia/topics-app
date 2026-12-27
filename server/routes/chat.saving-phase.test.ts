/**
 * The saving-phase brake through the real chat route: `POST /api/chat` with the
 * composer's mark, in a chat whose folder is a low-priority project of the usage
 * hub's budgets file, while the phase is on. The message is held (202, zero
 * turns, a question panel written on the chat) until the person presses the
 * proceed button, presses the later button (it then goes out by itself at the
 * end of the phase) or types a confirm word. Every other origin is untouched.
 *
 * Real: the chat route, the tool-response route, the hold service and its file.
 * Fake: the provider (it records its turns and ends them at once) and the
 * budgets file (a temporary one named by `USAGE_HUB_BUDGETS`).
 *
 * @covers USAGE-34
 */
import { chatRequest } from "../lib/chat-request-test-support";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { createChatRouter } from "./chat";
import { createToolResponseRoutes } from "./topics-tool-response";
import { resetBudgetsCacheForTests } from "../lib/saving-phase";
import { getSavingHold, LATER_LABEL, PROCEED_LABEL } from "../services/saving-hold";
import { resetHeldForTests } from "../services/turn-gate";
import type { AIProvider, StreamHandler } from "../providers/types";
import type { AppContext, Topic } from "../types";

const ROOT = testTmpDir("chat-saving-phase");
const BUDGETS = `${ROOT}/budgets.json`;
let ctx: AppContext;
let chat: ReturnType<typeof createChatRouter>;
let toolResponse: ReturnType<typeof createToolResponseRoutes>;
/** What the provider was asked to run: the text of each turn, in order. */
let turns: string[] = [];
let seq = 0;
let savedBudgetsEnv: string | undefined;

beforeAll(async () => {
  savedBudgetsEnv = process.env.USAGE_HUB_BUDGETS;
  process.env.USAGE_HUB_BUDGETS = BUDGETS;
  setupTestDataDir(`${ROOT}/data`);
  ctx = await createTestAppContext();
  (ctx as { broadcastToAll: (m: unknown) => void }).broadcastToAll = () => {};
  (ctx as { broadcastToTopicSubscribers: (id: string, m: unknown) => void }).broadcastToTopicSubscribers = () => {};
  const provider = {
    name: "topics",
    capabilities: new Set(["streaming"]),
    contextStrategy: "history-aware",
    get connected() { return true; },
    registerStreamHandler: () => {},
    unregisterStreamHandler: () => {},
    // A turn that ends at once, so the chat is free again for the next message.
    sendChat: (_sk: string, message: string, handler: StreamHandler) => {
      turns.push(message);
      return new Promise<{ runId?: string }>((resolve) => {
        setTimeout(() => {
          handler.onDone({ result: "", turnEnd: { end: "end_turn" } });
          resolve({ runId: `run-${turns.length}` });
        }, 10);
      });
    },
    defaultModel: () => "fake-model",
    abort: async () => {},
    start: () => {}, stop: () => {},
    complete: async () => ({ content: "" }),
  } as unknown as AIProvider;
  const resolveProvider = () => provider;
  chat = createChatRouter(ctx, {
    resolveProvider,
    detectLocalhostAutoNav: () => {}, bindTopicToProject: () => {}, resolveProjectRef: () => null,
    getProjectIdForTopic: () => null, getWorkspaceProjects: () => [], autoBindProject: () => {},
    watchSessionForSubagents: () => {}, updateUnreadCount: () => {},
    browserNavigatedTopics: new Set<string>(), WORKSPACE_DIR: `${ROOT}/ws`,
  } as never);
  // The click on the panel never reaches the provider or the relay: the hold answers first.
  toolResponse = createToolResponseRoutes(ctx, { resolveProvider, answerRelay: {} as never });
});

afterAll(async () => {
  getSavingHold()?.dispose();
  await Bun.sleep(80);
  if (savedBudgetsEnv === undefined) delete process.env.USAGE_HUB_BUDGETS;
  else process.env.USAGE_HUB_BUDGETS = savedBudgetsEnv;
  resetBudgetsCacheForTests();
  cleanupTestDataDir(ROOT);
});

beforeEach(() => {
  // Forget every hold and timer of the previous test; the file is read only at boot, so it cannot leak.
  getSavingHold()?.dispose();
  resetBudgetsCacheForTests();
  resetHeldForTests();
  turns = [];
});

// ---- budgets file ------------------------------------------------------------

const inSeconds = (s: number) => new Date(Date.now() + s * 1000).toISOString();

/** The hub's file: `Giochi` is low priority, `office` is work. `until` is the end of the phase. */
function writeBudgets(until: string): void {
  writeFileSync(BUDGETS, JSON.stringify({
    risparmio: { until },
    projects: {
      Giochi: { match: ["-tmp-giochi"], priority: "bassa", label: "Giochi" },
      office: { match: ["-tmp-office"], priority: "alta" },
    },
  }));
  resetBudgetsCacheForTests();
}

// ---- chats and requests --------------------------------------------------------

/** A chat whose topic sits in `folder` (`/tmp/giochi/...` matches `-tmp-giochi`). */
function chatIn(kind: "giochi" | "office"): string {
  const name = `s${++seq}`;
  const now = new Date().toISOString();
  const sessionKey = `topic:${name}`;
  ctx.saveSingleTopic({
    id: `t-${name}`, name, slug: name, parentId: null, links: [], sessionKey, color: "#5865f2", icon: "MessageSquare",
    createdAt: now, updatedAt: now, archived: false, provider: "topics", projectPath: `/tmp/${kind}/${name}`,
  } as Topic);
  return sessionKey;
}

/** POSTs to the chat route; a 200 is read to its end so the (instant) turn is over when this returns. */
async function post(sessionKey: string, content: string, extra: Record<string, unknown> = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const url = new URL("http://topics.test/api/chat");
  const req = chatRequest(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionKey, messages: [{ role: "user", content }], ...extra }),
  });
  const resp = (await chat(req, url, url.pathname, "POST"))!;
  if (resp.status === 200) { await resp.text().catch(() => {}); return { status: 200, body: {} }; }
  return { status: resp.status, body: (await resp.json().catch(() => ({}))) as Record<string, unknown> };
}

const typed = (sessionKey: string, content: string, extra: Record<string, unknown> = {}) =>
  post(sessionKey, content, { origin: "composer", ...extra });

const userRows = (sessionKey: string) => ctx.loadLocalMessages(sessionKey).filter((m) => m.role === "user");

/** The saving panel written on the chat: its tool call id and its question. */
function panelOf(sessionKey: string): { toolCallId: string; question: string; status: string } | null {
  for (const row of ctx.loadLocalMessages(sessionKey)) {
    if (row.role !== "assistant") continue;
    const calls = [
      ...((row as { toolCalls?: unknown[] }).toolCalls ?? []),
      ...(((row as { blocks?: Array<{ kind?: string; toolCall?: unknown }> }).blocks ?? []).filter((b) => b.kind === "tool").map((b) => b.toolCall)),
    ] as Array<{ id: string; name: string; status: string; args?: { questions?: Array<{ question: string }> } }>;
    const call = calls.find((c) => String(c.id).startsWith("saving-"));
    if (call) return { toolCallId: call.id, question: call.args?.questions?.[0]?.question ?? "", status: call.status };
  }
  return null;
}

/** The person's click on a button of the panel, as it is on the wire. */
async function click(sessionKey: string, label: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const panel = panelOf(sessionKey);
  if (!panel) throw new Error("no saving panel on the chat");
  const url = new URL("http://topics.test/api/chat/tool-response");
  const req = new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionKey, toolCallId: panel.toolCallId, response: { kind: "questions", answers: { [panel.question]: label } } }),
  });
  const resp = (await toolResponse(req, url, url.pathname, "POST"))!;
  return { status: resp.status, body: (await resp.json().catch(() => ({}))) as Record<string, unknown> };
}

/** Waits (up to `ms`) until `cond` holds. */
async function until(cond: () => boolean, ms = 5000): Promise<void> {
  for (let t = 0; t < ms && !cond(); t += 25) await Bun.sleep(25);
}

const settle = () => Bun.sleep(200);

// ---- 1, 2, 3: who is held -----------------------------------------------------

describe("a typed message in a non-work project, while the phase is on", () => {
  test("1. is held: 202 saving_phase, zero turns, the panel with both buttons is written", async () => {
    writeBudgets(inSeconds(3600));
    const sk = chatIn("giochi");
    const r = await typed(sk, "costruisci il livello due");
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ held: true, code: "saving_phase" });
    await settle();
    expect(turns).toHaveLength(0);

    const panel = panelOf(sk);
    expect(panel).not.toBeNull();
    expect(panel!.status).toBe("waiting_for_input");
    expect(panel!.question).toContain("Giochi");
    const row = ctx.loadLocalMessages(sk).find((m) => m.role === "assistant")!;
    const call = ((row as { toolCalls?: unknown[] }).toolCalls ?? [])
      .concat(((row as { blocks?: Array<{ kind?: string; toolCall?: unknown }> }).blocks ?? []).filter((b) => b.kind === "tool").map((b) => b.toolCall)) as Array<{
        name: string; userInputSchema?: { questions?: Array<{ options: Array<{ label: string }> }> };
      }>;
    const labels = call.find((c) => c.userInputSchema)?.userInputSchema?.questions?.[0]?.options.map((o) => o.label);
    expect(call.some((c) => c.name === "mcp__topics__ask_user_question")).toBe(true);
    expect(labels).toEqual([PROCEED_LABEL, LATER_LABEL]);
    // The person's words are on screen once, already.
    expect(userRows(sk).map((m) => m.content)).toEqual(["costruisci il livello due"]);
    expect(getSavingHold()!.peek(sk)).toEqual({ state: "pending", held: 1 });
  });

  test("2. a work project (office) starts its turn", async () => {
    writeBudgets(inSeconds(3600));
    const sk = chatIn("office");
    const r = await typed(sk, "sistema il bug");
    expect(r.status).toBe(200);
    expect(turns).toHaveLength(1);
    expect(panelOf(sk)).toBeNull();
    expect(getSavingHold()!.peek(sk)).toBeNull();
  });

  test("3. a phase that is over lets the low project start", async () => {
    writeBudgets(new Date(Date.now() - 60_000).toISOString());
    const sk = chatIn("giochi");
    const r = await typed(sk, "costruisci il livello due");
    expect(r.status).toBe(200);
    expect(turns).toHaveLength(1);
    expect(panelOf(sk)).toBeNull();
  });
});

// ---- 4: only the composer's mark opens the door -----------------------------------

describe("4. in the same low project, nothing but the composer's own message is stopped by the brake", () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["a wake after a background process (processExit)", { processExit: true }],
    ["a sub-agent report wake (subagentResults)", { subagentResults: true }],
    ["a scheduled job (origin automation, scheduled-job)", { origin: "automation", originSource: "scheduled-job" }],
    ["a channel turn (origin automation, channel-turn)", { origin: "automation", originSource: "channel-turn" }],
    ["an agent writing to the chat (fromAgent)", { fromAgent: true }],
    ["a composer mark on an agent's message (fromAgent + origin composer)", { fromAgent: true, origin: "composer" }],
    ["a composer mark on a wake (processExit + origin composer)", { processExit: true, origin: "composer" }],
    ["a message with no origin at all", {}],
  ];
  for (const [name, extra] of cases) {
    test(`${name} is never held with saving_phase`, async () => {
      writeBudgets(inSeconds(3600));
      const sk = chatIn("giochi");
      const r = await post(sk, "vai avanti", extra);
      expect(r.body.code).not.toBe("saving_phase");
      // The project pause is not on, so nothing else holds it either: it runs.
      expect(r.status).toBe(200);
      expect(turns).toHaveLength(1);
      expect(panelOf(sk)).toBeNull();
      expect(getSavingHold()!.peek(sk)).toBeNull();
    });
  }
});

// ---- 5, 6, 7: how a held message leaves --------------------------------------------

describe("what was held is delivered, once, as it was typed", () => {
  test("5. «Procedi» starts the turn with the ORIGINAL message, writes the row once and unlocks the chat (clientMessageId as the app sends it)", async () => {
    writeBudgets(inSeconds(3600));
    const sk = chatIn("giochi");
    const text = "scrivi la nota X con  due spazi e un accento: è così";
    const held = await typed(sk, text, { clientMessageId: "k-proceed" });
    expect(held.status).toBe(202);
    expect(turns).toHaveLength(0);

    const answer = await click(sk, PROCEED_LABEL);
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ ok: true, deliveredAs: "saving-hold", choice: "proceed" });
    await until(() => turns.length === 1);
    await settle();
    expect(turns).toHaveLength(1);
    expect(turns[0]).toContain(text);
    // The row the hold wrote when it was typed is the row of the turn: not a second copy.
    expect(userRows(sk).map((m) => m.content)).toEqual([text]);
    expect(panelOf(sk)!.status).toBe("success");

    // The chat stays unlocked until the phase ends: the next typed message goes straight through.
    const next = await typed(sk, "e adesso la nota Y");
    expect(next.status).toBe(200);
    expect(turns).toHaveLength(2);
    expect(turns[1]).toContain("e adesso la nota Y");
    expect(userRows(sk).map((m) => m.content)).toEqual([text, "e adesso la nota Y"]);
  });

  test("5b. a second click on a button the chat no longer waits on is refused or ignored, never a second turn", async () => {
    writeBudgets(inSeconds(3600));
    const sk = chatIn("giochi");
    await typed(sk, "una volta sola");
    await click(sk, PROCEED_LABEL);
    await until(() => turns.length === 1);
    await settle();
    const again = await click(sk, PROCEED_LABEL);
    expect(again.status === 200 || again.status === 400 || again.status === 404 || again.status === 409).toBe(true);
    await settle();
    expect(turns).toHaveLength(1);
    expect(userRows(sk)).toHaveLength(1);
  });

  test("6. «Lascia per dopo il reset»: no turn now, and the turn starts by itself at the end of the phase with the original message", async () => {
    writeBudgets(inSeconds(2));
    const sk = chatIn("giochi");
    const text = "rimanda a dopo il reset";
    const held = await typed(sk, text);
    expect(held.status).toBe(202);

    const answer = await click(sk, LATER_LABEL);
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ ok: true, deliveredAs: "saving-hold", choice: "later" });
    await settle();
    expect(turns).toHaveLength(0);
    expect(getSavingHold()!.peek(sk)).toEqual({ state: "later", held: 1 });
    expect(panelOf(sk)!.status).toBe("success");

    // The phase ends in ~2 s: the held message goes out on its own timer.
    await until(() => turns.length === 1, 6000);
    await settle();
    expect(turns).toHaveLength(1);
    expect(turns[0]).toContain(text);
    expect(userRows(sk).map((m) => m.content)).toEqual([text]);
    expect(getSavingHold()!.peek(sk)).toBeNull();
  });

  test("6b. same as 6, with the clientMessageId the app's composer always sends", async () => {
    writeBudgets(inSeconds(2));
    const sk = chatIn("giochi");
    const text = "rimanda a dopo il reset, con chiave";
    expect((await typed(sk, text, { clientMessageId: "k-later" })).status).toBe(202);
    expect((await click(sk, LATER_LABEL)).status).toBe(200);
    await settle();
    expect(turns).toHaveLength(0);
    await until(() => turns.length === 1, 6000);
    await settle();
    expect(turns).toHaveLength(1);
    expect(turns[0]).toContain(text);
    expect(userRows(sk).map((m) => m.content)).toEqual([text]);
  });

  test("7. typing «procedi» with the panel open is the same as the click: the original goes, the word is not a row", async () => {
    writeBudgets(inSeconds(3600));
    const sk = chatIn("giochi");
    const text = "il messaggio vero";
    expect((await typed(sk, text)).status).toBe(202);
    expect(turns).toHaveLength(0);

    const word = await typed(sk, "procedi");
    expect(word.status).toBe(202);
    expect(word.body).toMatchObject({ released: true, code: "saving_phase_lifted" });
    await until(() => turns.length === 1);
    await settle();
    expect(turns).toHaveLength(1);
    expect(turns[0]).toContain(text);
    expect(turns[0]).not.toBe("procedi");
    expect(userRows(sk).map((m) => m.content)).toEqual([text]);
    expect(panelOf(sk)!.status).toBe("success");
  });

  test("7c. «procedi» typed after «Lascia per dopo il reset» releases the held message too", async () => {
    writeBudgets(inSeconds(3600));
    const sk = chatIn("giochi");
    const text = "prima lascio, poi procedo";
    expect((await typed(sk, text)).status).toBe(202);
    expect((await click(sk, LATER_LABEL)).status).toBe(200);
    await settle();
    expect(turns).toHaveLength(0);
    const word = await typed(sk, "procedi");
    expect(word.status).toBe(202);
    expect(word.body).toMatchObject({ released: true });
    await until(() => turns.length === 1);
    await settle();
    expect(turns).toHaveLength(1);
    expect(turns[0]).toContain(text);
    expect(userRows(sk).map((m) => m.content)).toEqual([text]);
  });

  test("7b. «procedi» typed with NO panel open is a normal held message, not a release", async () => {
    writeBudgets(inSeconds(3600));
    const sk = chatIn("giochi");
    const r = await typed(sk, "procedi");
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ held: true, code: "saving_phase" });
    expect(turns).toHaveLength(0);
  });
});

// ---- 8: a broken or missing file is no brake ---------------------------------------

describe("8. a budgets file that cannot be used never stops a person", () => {
  test("invalid JSON: the message starts", async () => {
    writeFileSync(BUDGETS, "{ not json,,");
    resetBudgetsCacheForTests();
    const sk = chatIn("giochi");
    const r = await typed(sk, "scrivi lo stesso");
    expect(r.status).toBe(200);
    expect(turns).toHaveLength(1);
    expect(panelOf(sk)).toBeNull();
  });

  test("a JSON of the wrong shape (an array): the message starts", async () => {
    writeFileSync(BUDGETS, "[1,2,3]");
    resetBudgetsCacheForTests();
    const sk = chatIn("giochi");
    const r = await typed(sk, "scrivi lo stesso");
    expect(r.status).toBe(200);
    expect(turns).toHaveLength(1);
  });

  test("no file at all: the message starts", async () => {
    if (existsSync(BUDGETS)) rmSync(BUDGETS);
    resetBudgetsCacheForTests();
    const sk = chatIn("giochi");
    const r = await typed(sk, "scrivi lo stesso");
    expect(r.status).toBe(200);
    expect(turns).toHaveLength(1);
    expect(panelOf(sk)).toBeNull();
  });
});
