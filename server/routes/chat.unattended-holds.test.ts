/**
 * THE OTHER WAYS A TURN NOBODY WATCHES COULD WAIT FOR A PERSON.
 *
 * `chat.unattended-ask.test.ts` closed one: a turn a machine wake opened called
 * `ask_user_question`, the question sat on screen in a chat nobody looked at and
 * every other agent's message answered 409 `stream_in_flight` for hours. The
 * same wait could come from four more places, each driven here through its real
 * door: `POST /api/chat` with the real body, the real MCP bridge function a CLI
 * (or the native runtime) calls, and the real route behind it.
 *
 *  1. the CLI runtime asking through its MCP bridge (`callAskUserQuestion`);
 *  2. a goal nudge sent after the woken turn ended;
 *  3. a permission request (`callApprovalPrompt`, the CLI's `approval_prompt`);
 *  4. the confirmation before `send_mail` and a `google_call` write;
 *  5. the one automatic resume after a turn our tool budget cut.
 *
 * Every refusal is checked against a person's turn, which keeps its panel and
 * its confirmation (the session answers 409 to other agents meanwhile).
 *
 * @covers SUBAGENT-33
 * @covers SUBAGENT-34
 */
import { chatRequest } from "../lib/chat-request-test-support";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setupTestDataDir, createTestAppContext, testTmpDir } from "../../tests/integration/helpers";
import { slackMs } from "../../tests/helpers/time-slack";
import { createChatRouter } from "./chat";
import { createTopicsRouter } from "./topics";
import { createPermissionRouter } from "./permission";
import { createOutboundRouter } from "./outbound";
import { cancelAsk } from "../lib/ask-user-bridge";
import { cancelPermissionsForSession } from "../lib/permission-bridge";
import { recordResend, resendChainOf, type ResendChain } from "../lib/resend-count";
import { subagentResultCard } from "../services/subagent-wake";
import { goalNudgeText, TOOL_BUDGET_RESUME_TEXT } from "../services/goal-loop";
import { callApprovalPrompt, callAskUserQuestion } from "../mcp/human-prompt-tools";
import { callGoogleCall, callSendMail } from "../mcp/outbound-tools";
import { registerProvider, removeProvider } from "../providers";
import type { AIProvider, StreamHandler } from "../providers/types";
import type { AppContext, Topic } from "../types";

const TEST_DATA = testTmpDir("chat-unattended-holds-data");
beforeAll(() => setupTestDataDir(TEST_DATA));

registerProvider({ type: "openai", apiKey: "" } as never);
afterAll(() => { try { removeProvider("openai"); } catch { /* already gone */ } });

const OUTBOUND_ROOT = testTmpDir("chat-unattended-holds-outbound");
writeFileSync(
  join(OUTBOUND_ROOT, "client_secret.json"),
  JSON.stringify({ installed: { client_id: "fake-client-id", client_secret: "fake-client-secret" } }),
  "utf8",
);
/** No CLI behind either name exists: even a granted send could not leave this test. */
const OUTBOUND_ENV = {
  TOPICS_MAIL_CLI: "missing-mail-cli",
  TOPICS_MAIL_ACCOUNT: "first",
  TOPICS_MAIL_FROM: "first@example.test",
  TOPICS_MAIL_ACCOUNTS: "first:first@example.test",
  TOPICS_GOOGLE_CLI: "missing-google-cli",
  TOPICS_GOOGLE_CONFIG_DIR: join(OUTBOUND_ROOT, "gws-config"),
  TOPICS_GOOGLE_CLIENT_SECRET: join(OUTBOUND_ROOT, "client_secret.json"),
};

/** What the turn's model does with its one tool call. */
/** `down`: the API is still down, the turn fails with no answer (what a free probe meets). */
type Step = "ask" | "permission" | "mail" | "google" | "end" | "down";

const TOOL_OF: Record<Exclude<Step, "end" | "down">, { name: string; input: Record<string, unknown> }> = {
  ask: { name: "mcp__topics__ask_user_question", input: { questions: [{ class: "decision", question: "Which branch?", header: "Branch", options: [{ label: "site" }, { label: "app" }] }] } },
  permission: { name: "Bash", input: { command: "npm publish" } },
  mail: { name: "mcp__topics__send_mail", input: { to: "someone@example.test", subject: "Quote", body: "Here is the quote." } },
  google: { name: "mcp__topics__google_call", input: { service: "calendar", resource: "events", method: "insert", params: { calendarId: "primary" }, body: { summary: "Call" } } },
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (ready: () => boolean, budgetMs = slackMs(5_000)): Promise<void> => {
  const deadline = Date.now() + budgetMs;
  while (!ready() && Date.now() < deadline) await sleep(20);
};

async function harness(sessionKey: string, steps: Step[], providerName = "fake-stream", maxLegs = 1) {
  const ctx: AppContext = await createTestAppContext();
  const sent: Array<{ type: string; [k: string]: unknown }> = [];
  (ctx as { broadcastToAll: (m: unknown) => void }).broadcastToAll = (m) => { sent.push(m as never); };
  (ctx as { broadcastToTopicSubscribers: (id: string, m: unknown) => void })
    .broadcastToTopicSubscribers = (_id, m) => { sent.push(m as never); };
  ctx.saveSingleTopic({
    id: sessionKey.slice("topic:".length), name: "holds", slug: "holds", parentId: null, links: [],
    sessionKey, color: "#5865f2", icon: "MessageSquare",
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    archived: false, provider: "openai",
  } as Topic);

  const topicsRouter = createTopicsRouter(ctx);
  const permissionRouter = createPermissionRouter(ctx, {});
  const outboundRouter = createOutboundRouter(ctx, {
    env: OUTBOUND_ENV,
    searchDirs: [OUTBOUND_ROOT],
    stagingRoot: join(OUTBOUND_ROOT, "staging"),
    cliTimeoutMs: 2_000,
  });

  /** Every leg answer the bridge received, in order: the route's own words. */
  const legs: Array<Record<string, unknown>> = [];
  /** The fetch a bridge subprocess uses, wired to the routes in this process. */
  const bridgeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const req = new Request(url.toString(), init);
    const router = url.pathname.includes("/outbound/") ? outboundRouter : permissionRouter;
    const resp = (await router(req, url, url.pathname, (init?.method ?? "GET").toUpperCase())) as Response;
    const text = await resp.text();
    try { legs.push(JSON.parse(text) as Record<string, unknown>); } catch { /* not JSON */ }
    return new Response(text, { status: resp.status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const bridgeArgs = { baseUrl: "http://topics.test", sessionKey } as never;
  const quick = { maxLegs, legMs: 200, backoffMs: [0], transportGraceMs: 0 };

  /** The bridge call the model's tool makes, run to its end: what the model reads back. */
  const results: string[] = [];
  const callBridge = async (step: Exclude<Step, "end" | "down">, id: string): Promise<string> => {
    const { input } = TOOL_OF[step];
    try {
      if (step === "ask") return await callAskUserQuestion(bridgeArgs, input as never, bridgeFetch, quick);
      if (step === "permission") return await callApprovalPrompt(bridgeArgs, { tool_name: "Bash", input, tool_use_id: id }, bridgeFetch, quick);
      if (step === "mail") return await callSendMail(bridgeArgs, input, bridgeFetch, quick);
      return await callGoogleCall(bridgeArgs, input, bridgeFetch, quick);
    } catch (err) {
      return `error: ${err instanceof Error ? err.message : String(err)}`;
    }
  };

  let runs = 0;
  const run = (handler: StreamHandler): Promise<{ runId: string }> => {
    const nth = runs++;
    const step = steps[nth] ?? "end";
    if (step === "end") {
      queueMicrotask(() => handler.onDone({ content: [{ type: "text", text: "ok" }] } as never));
      return Promise.resolve({ runId: `run-${nth}` });
    }
    if (step === "down") {
      queueMicrotask(() => handler.onError("API Error: 529 overloaded"));
      return Promise.resolve({ runId: `run-${nth}` });
    }
    void (async () => {
      const id = `toolu_${step}_${nth}`;
      const { name, input } = TOOL_OF[step];
      handler.onToolStart(id, name, input as never);
      handler.onToolExecStart?.(id);
      if (step === "ask") {
        handler.onUserInputRequired?.(id, name, { kind: "questions", questions: [{ question: "Which branch?", header: "Branch", options: [{ label: "site" }, { label: "app" }] }] } as never);
      }
      const result = await callBridge(step, id);
      results.push(result);
      handler.onToolResult(id, result, result.startsWith("error:"));
      handler.onDone({ content: [{ type: "text", text: `got ${result}` }] } as never);
    })();
    return Promise.resolve({ runId: `run-${nth}` });
  };
  const provider = {
    name: providerName,
    capabilities: new Set(["streaming", "tool-phases"]),
    contextStrategy: "history-aware",
    get connected() { return true; },
    registerStreamHandler: () => {},
    unregisterStreamHandler: () => {},
    sendChat: (_sk: string, _message: string, handler: StreamHandler) => run(handler),
    reattach: (_sk: string, handler: StreamHandler) => run(handler).then((r) => r.runId),
    defaultModel: () => "fake-model",
    abort: async () => {},
    start: () => {}, stop: () => {},
    complete: async () => ({ content: "" }),
  } as unknown as AIProvider;

  const chatRouter = createChatRouter(ctx, {
    resolveProvider: () => provider,
    detectLocalhostAutoNav: () => {},
    bindTopicToProject: () => {},
    resolveProjectRef: () => null,
    getProjectIdForTopic: () => null,
    getWorkspaceProjects: () => [],
    autoBindProject: () => {},
    watchSessionForSubagents: () => {},
    updateUnreadCount: () => {},
    browserNavigatedTopics: new Set<string>(),
    WORKSPACE_DIR: testTmpDir("chat-unattended-holds-ws"),
  } as never);

  const chat = async (body: Record<string, unknown>): Promise<Response> => {
    const url = new URL("http://topics.test/api/chat");
    const resp = await chatRouter(chatRequest(url.toString(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionKey, ...body }),
    }), url, "/api/chat", "POST");
    resp?.body?.cancel().catch(() => {});
    return resp as Response;
  };

  /** The exact body the sub-agent wake sends (`services/subagent-wake.ts`). */
  const wake = () => chat({
    messages: [{ role: "user", content: "The sub-agent finished." }],
    subagentResults: [subagentResultCard({ agentId: "a1", name: "scout", turn: 1, status: "completed", partial: false, text: "Two options." } as never)],
  });
  const person = () => chat({ messages: [{ role: "user", content: "Please do it" }] });
  /** The body the goal loop resends after a turn that left the goal open (`services/goal-continuation.ts`). */
  const goalNudge = (attempt = 1) => chat({ goalNudge: attempt, messages: [{ role: "user", content: goalNudgeText("Ship the quote") }] });
  /** A person's Retry of that nudge: the same words, without the loop's field (the client resends the row's text). */
  const retryNudge = () => chat({ retry: true, messages: [{ role: "user", content: goalNudgeText("Ship the quote") }] });
  /** The exact body a card's outcome sends (`services/card-outcome-wake.ts`). */
  const cardOutcome = () => chat({ cardOutcome: true, messages: [{ role: "user", content: "The card you sent to work is done." }] });
  /** The exact body a mail wait sends when its mail arrives (`mail/waits/chat-wake.ts`). */
  const mailWake = () => chat({ cardOutcome: true, messages: [{ role: "user", content: "The mail you were waiting for arrived." }] });
  /** The body the boot resume sends for the chat's last user row (`lib/ripresa-boot.ts`): its words, an attempt, its id. */
  /**
   * One free probe of the boot sweep (`lib/ripresa-boot.ts`, `nextResend` then
   * the resend): the chain of the chat's last user row, one more free probe on
   * it, the count written, then the resend with `ripresa: attempts` (0 here)
   * and `resendOf` = the chain's key.
   */
  const sweepProbe = async (): Promise<{ resp: Response; chain: ResendChain }> => {
    const last = ctx.db.query(`SELECT id, content FROM messages WHERE session_key = ? AND role = 'user' ORDER BY rowid DESC LIMIT 1`)
      .get(sessionKey) as { id: string; content: string };
    const before = resendChainOf(ctx.db, sessionKey, last.id) ?? { messageId: last.id, attempts: 0, freeProbes: 0 };
    const chain = { ...before, freeProbes: before.freeProbes + 1 };
    recordResend(ctx.db, sessionKey, chain);
    const resp = await chat({ ripresa: chain.attempts, resendOf: chain.messageId, messages: [{ role: "user", content: last.content }] });
    return { resp, chain };
  };
  const bootResume = (attempt = 1) => {
    const last = ctx.db.query(`SELECT id, content FROM messages WHERE session_key = ? AND role = 'user' ORDER BY rowid DESC LIMIT 1`)
      .get(sessionKey) as { id: string; content: string };
    return chat({ ripresa: attempt, resendOf: last.id, messages: [{ role: "user", content: last.content }] });
  };
  /** The body the one resume after our tool budget sends (`services/goal-continuation.ts`, mark `ripresa`). */
  const budgetResume = () => chat({ ripresa: 1, toolBudgetResume: 1, messages: [{ role: "user", content: TOOL_BUDGET_RESUME_TEXT }] });
  /** A person's Retry of the budget resume's row: its words, without the resume's fields. */
  const retryBudgetResume = () => chat({ retry: true, messages: [{ role: "user", content: TOOL_BUDGET_RESUME_TEXT }] });
  const agentMessage = () => chat({ fromAgent: true, messages: [{ role: "user", content: "ping from another agent" }] });
  const settled = () => until(() => !ctx.isStreaming(sessionKey));
  const panels = () => sent.filter((m) => m.type === "stream:tool_user_input_required" || m.type === "stream:tool_permission_required");
  const finish = async () => {
    cancelAsk(sessionKey);
    cancelPermissionsForSession(sessionKey);
    await post(topicsRouter, "/api/chat/abort", { sessionKey });
    await settled();
  };
  const post = (router: typeof topicsRouter, path: string, body: unknown) => {
    const url = new URL(`http://topics.test${path}`);
    return router(new Request(url.toString(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }), url, url.pathname, "POST") as Promise<Response>;
  };

  return { ctx, legs, results, panels, wake, person, goalNudge, retryNudge, retryBudgetResume, sweepProbe, cardOutcome, mailWake, bootResume, budgetResume, agentMessage, settled, finish };
}

/** A woken turn whose one tool waits for a person: refused, no panel, turn over, session free. */
async function expectRefusedOnWake(sk: string, step: Exclude<Step, "end">, providerName?: string) {
  const h = await harness(sk, [step], providerName);
  try {
    expect((await h.wake()).status).toBe(200);
    await until(() => h.results.length > 0);
    expect(h.legs[0]).toMatchObject(step === "mail" || step === "google" ? { refused: true } : { cancelled: true });
    expect(String(h.legs[0]?.reason)).toContain("nobody opened this turn");
    expect(h.panels()).toEqual([]);
    await h.settled();
    expect(h.ctx.isStreaming(sk)).toBeUndefined();
    expect((await h.agentMessage()).status).toBe(200);
    await h.settled();
    return h;
  } finally {
    await h.finish();
  }
}

/** The same tool on a person's turn: it waits, its panel is up, other agents get 409. */
async function expectHeldForPerson(sk: string, step: Exclude<Step, "end">) {
  // Several legs: the turn must still be waiting when the other agent writes.
  const h = await harness(sk, [step], undefined, 10);
  try {
    expect((await h.person()).status).toBe(200);
    await until(() => h.legs.length > 0);
    expect(h.legs[0]).toMatchObject({ pending: true });
    expect(h.panels().length).toBeGreaterThan(0);
    expect((await h.agentMessage()).status).toBe(409);
  } finally {
    await h.finish();
  }
}

describe("1. the CLI runtime asks through its MCP bridge", () => {
  test("a woken claude-code turn: the bridge's question is cancelled, the turn ends", async () => {
    const h = await expectRefusedOnWake("topic:holds-cli-ask", "ask", "claude-code");
    expect(h.results[0]).toContain("cancelled before the human answered");
  });
});

describe("2. a goal nudge after a woken turn", () => {
  test("the nudge continues the woken turn: its question is refused", async () => {
    const sk = "topic:holds-nudge-after-wake";
    const h = await harness(sk, ["end", "ask"]);
    try {
      expect((await h.wake()).status).toBe(200);
      await h.settled();
      expect((await h.goalNudge()).status).toBe(200);
      await until(() => h.results.length > 0);
      expect(h.legs[0]).toMatchObject({ cancelled: true });
      expect(h.panels()).toEqual([]);
      await h.settled();
      expect((await h.agentMessage()).status).toBe(200);
      await h.settled();
    } finally {
      await h.finish();
    }
  });

  test("a nudge after a person's turn keeps the question on screen", async () => {
    const sk = "topic:holds-nudge-after-person";
    const h = await harness(sk, ["end", "ask"], undefined, 10);
    try {
      expect((await h.person()).status).toBe(200);
      await h.settled();
      expect((await h.goalNudge()).status).toBe(200);
      await until(() => h.legs.length > 0);
      expect(h.legs[0]).toMatchObject({ pending: true });
      expect(h.panels().length).toBeGreaterThan(0);
      expect((await h.agentMessage()).status).toBe(409);
    } finally {
      await h.finish();
    }
  });
});

describe("3. a permission request on a woken turn", () => {
  test("refused with a reason, read by the CLI as a deny", async () => {
    const h = await expectRefusedOnWake("topic:holds-permission-wake", "permission");
    expect(h.results[0]).toContain("\"behavior\":\"deny\"");
  });

  test("a person's turn keeps the permission panel", async () => {
    await expectHeldForPerson("topic:holds-permission-person", "permission");
  });
});

describe("4. the confirmation before a send on a woken turn", () => {
  test("send_mail is refused, nothing leaves", async () => {
    const h = await expectRefusedOnWake("topic:holds-mail-wake", "mail");
    expect(h.results[0]).toContain("send_mail: nothing was done");
  });

  test("a google_call write is refused, nothing runs", async () => {
    const h = await expectRefusedOnWake("topic:holds-google-wake", "google");
    expect(h.results[0]).toContain("google_call: nothing was done");
  });

  test("a person's turn keeps the send confirmation", async () => {
    await expectHeldForPerson("topic:holds-mail-person", "mail");
  });
});

describe("5. the resume after our tool budget cut a woken turn", () => {
  /** Opens the first turn, lets it end, then sends the budget resume, whose turn asks. */
  const resumeAsks = async (sk: string, open: "wake" | "person" | "nudge-after-wake") => {
    const h = await harness(sk, open === "nudge-after-wake" ? ["end", "end", "ask"] : ["end", "ask"], undefined, open === "person" ? 10 : 1);
    if (open === "person") expect((await h.person()).status).toBe(200);
    else expect((await h.wake()).status).toBe(200);
    await h.settled();
    if (open === "nudge-after-wake") {
      expect((await h.goalNudge()).status).toBe(200);
      await h.settled();
    }
    expect((await h.budgetResume()).status).toBe(200);
    await until(() => h.legs.length > 0);
    return h;
  };

  test("the resume of a woken turn refuses its question and frees the session", async () => {
    const sk = "topic:holds-budget-after-wake";
    const h = await resumeAsks(sk, "wake");
    try {
      expect(h.legs[0]).toMatchObject({ cancelled: true });
      expect(h.panels()).toEqual([]);
      await h.settled();
      expect((await h.agentMessage()).status).toBe(200);
      await h.settled();
    } finally {
      await h.finish();
    }
  });

  test("the resume of a nudge that continued a woken turn refuses too", async () => {
    const sk = "topic:holds-budget-after-nudge";
    const h = await resumeAsks(sk, "nudge-after-wake");
    try {
      expect(h.legs[0]).toMatchObject({ cancelled: true });
      expect(h.panels()).toEqual([]);
    } finally {
      await h.finish();
    }
  });

  test("the resume of a person's turn keeps the question on screen", async () => {
    const sk = "topic:holds-budget-after-person";
    const h = await resumeAsks(sk, "person");
    try {
      expect(h.legs[0]).toMatchObject({ pending: true });
      expect(h.panels().length).toBeGreaterThan(0);
      expect((await h.agentMessage()).status).toBe(409);
    } finally {
      await h.finish();
    }
  });
});

/** The turn that asks: refused, no panel, the session free for the next agent. */
async function expectRefused(h: Awaited<ReturnType<typeof harness>>) {
  expect(h.legs[0]).toMatchObject({ cancelled: true });
  expect(h.panels()).toEqual([]);
  await h.settled();
  expect((await h.agentMessage()).status).toBe(200);
  await h.settled();
}

/** The turn that asks: held for the person in front of it, panel up, other agents get 409. */
async function expectHeld(h: Awaited<ReturnType<typeof harness>>) {
  expect(h.legs[0]).toMatchObject({ pending: true });
  expect(h.panels().length).toBeGreaterThan(0);
  expect((await h.agentMessage()).status).toBe(409);
}

describe("6. a person's Retry of a nudge that continued a woken turn", () => {
  test("the next nudge continues the person's turn: its question stays on screen", async () => {
    const sk = "topic:holds-retry-of-nudge";
    const h = await harness(sk, ["end", "end", "end", "ask"], undefined, 10);
    try {
      expect((await h.wake()).status).toBe(200);
      await h.settled();
      expect((await h.goalNudge(1)).status).toBe(200);
      await h.settled();
      expect((await h.retryNudge()).status).toBe(200);
      await h.settled();
      expect((await h.goalNudge(2)).status).toBe(200);
      await until(() => h.legs.length > 0);
      await expectHeld(h);
    } finally {
      await h.finish();
    }
  });
});

describe("7. a card's outcome and a mail wait are wakes for what follows them", () => {
  for (const kind of ["cardOutcome", "mailWake"] as const) {
    test(`${kind}: the nudge after it refuses its question`, async () => {
      const sk = `topic:holds-nudge-after-${kind}`;
      const h = await harness(sk, ["end", "ask"]);
      try {
        expect((await h[kind]()).status).toBe(200);
        await h.settled();
        expect((await h.goalNudge()).status).toBe(200);
        await until(() => h.legs.length > 0);
        await expectRefused(h);
      } finally {
        await h.finish();
      }
    });
  }

  test("cardOutcome: the budget resume after it refuses its question", async () => {
    const sk = "topic:holds-budget-after-card-outcome";
    const h = await harness(sk, ["end", "ask"]);
    try {
      expect((await h.cardOutcome()).status).toBe(200);
      await h.settled();
      expect((await h.budgetResume()).status).toBe(200);
      await until(() => h.legs.length > 0);
      await expectRefused(h);
    } finally {
      await h.finish();
    }
  });
});

describe("8. the boot resumes a nudge that continued a woken turn", () => {
  test("the resume names the nudge's row: the walk goes past it to the wake, the question is refused", async () => {
    const sk = "topic:holds-boot-resume-of-nudge";
    const h = await harness(sk, ["end", "end", "ask"]);
    try {
      expect((await h.wake()).status).toBe(200);
      await h.settled();
      expect((await h.goalNudge()).status).toBe(200);
      await h.settled();
      expect((await h.bootResume()).status).toBe(200);
      await until(() => h.legs.length > 0);
      await expectRefused(h);
    } finally {
      await h.finish();
    }
  });

  test("the boot resume of a nudge after a person's turn keeps the question on screen", async () => {
    const sk = "topic:holds-boot-resume-of-person-nudge";
    const h = await harness(sk, ["end", "end", "ask"], undefined, 10);
    try {
      expect((await h.person()).status).toBe(200);
      await h.settled();
      expect((await h.goalNudge()).status).toBe(200);
      await h.settled();
      expect((await h.bootResume()).status).toBe(200);
      await until(() => h.legs.length > 0);
      await expectHeld(h);
    } finally {
      await h.finish();
    }
  });
});

describe("9. a person's Retry of the budget resume after a woken turn", () => {
  test("the next nudge continues the person's turn: its question stays on screen", async () => {
    const sk = "topic:holds-retry-of-budget-resume";
    const h = await harness(sk, ["end", "end", "end", "ask"], undefined, 10);
    try {
      expect((await h.wake()).status).toBe(200);
      await h.settled();
      expect((await h.budgetResume()).status).toBe(200);
      await h.settled();
      expect((await h.retryBudgetResume()).status).toBe(200);
      await h.settled();
      expect((await h.goalNudge()).status).toBe(200);
      await until(() => h.legs.length > 0);
      await expectHeld(h);
    } finally {
      await h.finish();
    }
  });
});

describe("10. a boot resend that spends no attempt (ripresa: 0, the API was still down)", () => {
  // `nextResend` (lib/ripresa-boot.ts) counts a free probe without raising
  // `attempts`, and a continuation cut by a restart starts its chain at 0: the
  // resend then goes out as `ripresa: 0` with its `resendOf`.
  test("the resend of a nudge that continued a woken turn still refuses its question", async () => {
    const sk = "topic:holds-free-probe-of-nudge";
    const h = await harness(sk, ["end", "end", "ask"]);
    try {
      expect((await h.wake()).status).toBe(200);
      await h.settled();
      expect((await h.goalNudge()).status).toBe(200);
      await h.settled();
      expect((await h.bootResume(0)).status).toBe(200);
      await until(() => h.legs.length > 0);
      await expectRefused(h);
    } finally {
      await h.finish();
    }
  });
});

describe("11. two free probes in a row after a woken turn (ripresa: 0 twice)", () => {
  // The first probe's copy must join the chain: the next probe then names the
  // wake again (the walk reaches it) and the free probes add up on one key, so
  // MAX_FREE_PROBES bounds them. Unlinked, the second probe named the copy,
  // which carries no `wake`, and its question stayed pending.
  test("the second probe still refuses its question, and the probes count on the wake's key", async () => {
    const sk = "topic:holds-two-free-probes";
    const h = await harness(sk, ["down", "down", "ask"]);
    try {
      expect((await h.wake()).status).toBe(200);
      await h.settled();
      const first = await h.sweepProbe();
      expect(first.resp.status).toBe(200);
      await h.settled();
      const second = await h.sweepProbe();
      expect(second.resp.status).toBe(200);
      await until(() => h.legs.length > 0);
      await expectRefused(h);
      expect(second.chain.messageId).toBe(first.chain.messageId);
      expect(second.chain.freeProbes).toBe(2);
    } finally {
      await h.finish();
    }
  });
});
