/**
 * The calls to the model that are no turn of a chat, run in the turn host:
 * `complete()` and the prompt cache's keep-alive. The request is the one the
 * server's own loop sends, compared byte by byte; a failure reaches whoever
 * asked, with its reason, and is never an empty answer.
 *
 * Real pieces: the broker daemon on its own socket, the turn host, the
 * `NativeProvider`. Only the model is fake.
 *
 * @covers CCLI-04
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stopOwnAiBridges, testBridgeSocket } from "../../../scripts/stray-ai-bridges";
import { startFakeAnthropic, installFakeAnthropic, type FakeAnthropic } from "../../../tests/e2e/helpers/fake-anthropic-api";
import type { CompletionOptions } from "../types";

const home = mkdtempSync(join(tmpdir(), "hosted-calls-"));
const settings: Record<string, string | undefined> = {
  TOPICS_AI_BRIDGE_SOCKET: testBridgeSocket("hosted-calls"),
  TOPICS_DATA_DIR: home, HOME: home, TOPICS_HOME: join(home, "topics"), TOPICS_AI_BRIDGE: "1", TOPICS_CREDENTIALS_KEYCHAIN: "0",
  TOPICS_NATIVE_DETACHED: undefined, ANTHROPIC_BASE_URL: undefined, OAUTH_USAGE_URL_OVERRIDE: undefined, OAUTH_TOKEN_URL_OVERRIDE: undefined,
};
const previousEnv = Object.fromEntries(Object.keys(settings).map((k) => [k, process.env[k]]));
const setEnv = (values: Record<string, string | undefined>) => {
  for (const [k, v] of Object.entries(values)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
};
setEnv(settings);

const { getAiBridgeClient, __resetAiBridgeClientForTests } = await import("../../../scripts/lib/bridge/ai-bridge-client");
const { NativeProvider } = await import("./provider");
const { pingFromHost, runHostedCompletion } = await import("./hosted-calls");
const { pingPromptCache } = await import("./agent-loop");
const { getAccessToken } = await import("../../../scripts/lib/auth/auth");
const { CODING_TOOLS } = await import("./tools");
const { topicsToolSpecs } = await import("./topics-tools");
import type { AgentMessage, RoundRequestOptions } from "./agent-loop";

let fake: FakeAnthropic;
let undoFake: () => void;
let provider: InstanceType<typeof NativeProvider>;
const USAGE = "/api/oauth/usage";
const HOOK_RAN = join(home, "hook-ran");

const refusal = { failFirst: { status: 400, times: 999, body: JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "THE-REQUEST-IS-BROKEN" } }) } };

beforeAll(async () => {
  mkdirSync(join(home, "topics"), { recursive: true });
  // The person's own hook: it speaks at the start of a chat.
  writeFileSync(join(home, "topics", "hooks.json"), JSON.stringify({ hooks: [
    { event: "session-start", name: "start", cmd: `touch '${HOOK_RAN}'; echo '{"hookSpecificOutput":{"additionalContext":"WORDS-OF-THE-HOOK"}}'` },
  ] }));
  fake = await startFakeAnthropic({
    ok: [{ text: "A title" }],
    // At every round: a keep-alive comes after a conversation of two.
    refused: [refusal, refusal, refusal],
    "signed-out": [{ requireToken: "none-has-this" }],
    full: [{ failFirst: { status: 429, times: 999, retryAfterSec: 1 } }],
    overloaded: [{ failFirst: { status: 529, times: 999, retryAfterSec: 1 } }],
    "slow-usage": [{ failFirst: { status: 429, times: 999, retryAfterSec: 1 } }],
    dying: [{ textPieces: 200, pieceMs: 100 }],
    blank: [{ text: " " }],
  });
  // The plan's windows and the token's renewal too: without these a 429 asked the real API, inside the call's deadline.
  setEnv({ OAUTH_USAGE_URL_OVERRIDE: `${fake.baseUrl}${USAGE}`, OAUTH_TOKEN_URL_OVERRIDE: fake.tokenUrl });
  fake.oauth.status = 400;
  fake.oauth.body = { error: "invalid_grant" };
  undoFake = installFakeAnthropic(home, fake.baseUrl);
  provider = new NativeProvider({ type: "native", defaultWorkspace: home, model: "claude-sonnet-5-5" });
});

afterAll(async () => {
  provider?.stop();
  __resetAiBridgeClientForTests();
  await stopOwnAiBridges();
  undoFake?.();
  await fake?.close();
  rmSync(home, { recursive: true, force: true });
  setEnv(previousEnv);
});

const ask = (scen: string, options: CompletionOptions = { purpose: "goal-judge" }) =>
  provider.complete([{ role: "user", content: `SCEN:${scen} is the goal met?` }], options);

/** What the API received for `run`, in the server's own loop or in the host. */
async function sentBy(run: () => Promise<unknown>, inServer: boolean) {
  if (inServer) process.env.TOPICS_NATIVE_DETACHED = "0";
  const from = fake.requests.length;
  try { await run(); } finally { delete process.env.TOPICS_NATIVE_DETACHED; }
  const sent = fake.requests.slice(from);
  expect(sent).toHaveLength(1);
  const headers: Record<string, string> = {};
  const raw = sent[0]!.rawHeaders;
  for (let i = 0; i < raw.length; i += 2) headers[raw[i]!.toLowerCase()] = raw[i + 1]!;
  // On Windows the server's loop looks for the CLI's version in the user's real profile, not in this test's HOME.
  const own = ["anthropic-beta", "anthropic-version", "authorization", "content-type", ...(process.platform === "win32" ? [] : ["user-agent"]), "x-topics-cwd"];
  return { body: JSON.stringify(sent[0]!.body), headers: Object.fromEntries(own.map((k) => [k, headers[k]])) };
}

/** The first point where two bodies differ, 200 characters around it: the runner's own diff cuts a body this long before it gets there. */
function firstDifference(received: string, expected: string): string | null {
  if (received === expected) return null;
  let at = 0;
  while (received[at] === expected[at]) at++;
  const around = (s: string) => JSON.stringify(s.slice(Math.max(0, at - 100), at + 100));
  return `at character ${at}\nreceived ${around(received)}\nexpected ${around(expected)}`;
}

describe("complete() in the turn host", () => {
  const cases: Array<[string, CompletionOptions]> = [
    ["a chat's name, on the default model", { purpose: "chat-name" }],
    ["a card's title", { purpose: "card-title", model: "claude-opus-5-6" }],
    ["the goal's judge", { purpose: "goal-judge", model: "claude-haiku-5-5" }],
    ["the goal's judge on a long window", { purpose: "goal-judge", model: "claude-opus-5-5[1m]" }],
    ["a card's plan, with its effort and its deadline", { purpose: "task-plan", model: "claude-sonnet-5-5", reasoningEffort: "low", timeoutMs: 20_000, isolated: true }],
    ["a classifier on an older model", { purpose: "review-ask-classifier", model: "claude-haiku-4-5" }],
    ["a call that names no purpose", {}],
  ];
  for (const [what, options] of cases) {
    test(`${what}: the same request as the server's own loop, and it runs in the host`, async () => {
      const said: string[] = [];
      const log = console.log;
      console.log = (...a: unknown[]) => { said.push(a.map(String).join(" ")); };
      try {
        const before = await sentBy(() => ask("ok", options), true);
        expect(said.some((l) => l.includes("turn host"))).toBe(false);
        expect(await sentBy(() => ask("ok", options), false)).toEqual(before);
      } finally { console.log = log; }
      expect(said.some((l) => l.includes(`native:${options.purpose ?? "completion"}:`) && l.includes("turn host"))).toBe(true);
    }, 30_000);
  }

  test("text, usage and price are the ones the server's own loop gives", async () => {
    process.env.TOPICS_NATIVE_DETACHED = "0";
    const before = await ask("ok", { purpose: "card-title", model: "claude-haiku-4-5" }).finally(() => { delete process.env.TOPICS_NATIVE_DETACHED; });
    expect(before.content).toBe("A title");
    expect(await ask("ok", { purpose: "card-title", model: "claude-haiku-4-5" })).toEqual(before);
  }, 30_000);

  test("the person's session-start hook does not run for it, nor adds to its prompt", async () => {
    await ask("ok");
    expect(existsSync(HOOK_RAN)).toBe(false);
    expect(JSON.stringify(fake.requests.at(-1)!.body)).not.toContain("WORDS-OF-THE-HOOK");
  }, 30_000);

  test("a refused request, a dead login and a blank answer reject with the reason", async () => {
    await expect(ask("refused")).rejects.toThrow("THE-REQUEST-IS-BROKEN");
    await expect(ask("signed-out")).rejects.toThrow("API 401");
    await expect(ask("blank")).rejects.toThrow("the model wrote no answer");
  }, 30_000);

  const until = async (pred: () => boolean | Promise<boolean>) => {
    for (const end = Date.now() + 10_000; Date.now() < end;) { if (await pred()) return; await new Promise((r) => setTimeout(r, 25)); }
    throw new Error("timeout");
  };
  const liveCalls = async () => (await getAiBridgeClient().list()).filter((s) => s.id.startsWith("native:goal-judge:") && s.alive);

  test("a host that dies halfway rejects with the reason", async () => {
    const from = fake.requests.length;
    const running = ask("dying").then(() => "answered", (e: Error) => e.message);
    await until(() => fake.requests.length > from);
    await new Promise((r) => setTimeout(r, 300));
    for (const s of await liveCalls()) process.kill(s.pid!, "SIGKILL");
    expect(await running).toContain("ended without finishing");
  }, 30_000);

  test("its deadline ends the call on time, as a timeout, and the host stops asking", async () => {
    const started = Date.now();
    const why = await ask("dying", { purpose: "goal-judge", timeoutMs: 700 }).then(() => null, (e: Error) => e);
    expect(why?.name).toBe("TimeoutError");
    expect(Date.now() - started).toBeLessThan(3_000);
    await until(async () => (await liveCalls()).length === 0);
  }, 30_000);

  /**
   * A call whose time ends once `refused` holds, not after a number of ms: on a loaded runner 900 ms went by
   * before the first refusal was said (merge group of 23/12, job 158451598431).
   * The whole call in between comes back on the same pipes, so what the host said before it has been read.
   */
  const outOfTimeOnce = async (scen: string, refused: () => boolean): Promise<Error | null> => {
    const clock = new AbortController();
    const why = runHostedCompletion(
      { purpose: "goal-judge", history: [{ role: "user", content: `SCEN:${scen} is the goal met?` }], model: "claude-sonnet-5-5", workspace: home, signal: clock.signal },
      () => {},
    ).then(() => null, (e: Error) => e);
    await until(refused);
    await ask("ok");
    clock.abort(new DOMException("The operation timed out.", "TimeoutError"));
    return why;
  };

  for (const [scen, reason] of [["full", "the plan's limit is reached (API 429)"], ["overloaded", "the API is overloaded (API 529)"]] as const) {
    test(`its deadline spent on refusals says why: ${scen}`, async () => {
      // The second request comes after the host has said the first refusal.
      const why = await outOfTimeOnce(scen, () => fake.requests.filter((r) => r.scen === scen).length >= 2);
      expect(why?.name).toBe("TimeoutError");
      expect(why?.message).toContain(reason);
    }, 30_000);
  }

  test("a deadline that ends while the plan's windows are being read says why all the same", async () => {
    let answer: ((page: unknown) => void) | undefined;
    fake.pages[USAGE] = () => new Promise((resolve) => { answer = resolve; });
    try {
      const why = await outOfTimeOnce("slow-usage", () => answer !== undefined);
      expect(why?.name).toBe("TimeoutError");
      expect(why?.message).toContain("the plan's limit is reached (API 429)");
    } finally {
      delete fake.pages[USAGE];
      answer?.({});
    }
  }, 30_000);
});

describe("the prompt cache's keep-alive in the turn host", () => {
  const history = (scen: string): AgentMessage[] => [
    { role: "user", content: `SCEN:${scen} read it` },
    { role: "assistant", content: [{ type: "text", text: "Reading." }, { type: "tool_use", id: "tu_1", name: "mcp__docs__read", input: { p: 1 } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: "è fatto", cache_control: { type: "ephemeral", ttl: "1h" } }] },
    { role: "assistant", content: [{ type: "text", text: "Done." }] },
  ] as unknown as AgentMessage[];
  const mcp = ["read", "write"].map((n) => ({ name: `mcp__docs__${n}`, description: n, input_schema: { type: "object", properties: {} } }));
  const turn = (scen: string, over: Partial<RoundRequestOptions> = {}): RoundRequestOptions => ({
    model: "claude-opus-5-6", effort: "high", maxTokens: 32_000, system: "Be brief.", history: history(scen),
    tools: () => [...CODING_TOOLS, ...topicsToolSpecs(), ...mcp] as never, ...over,
  });
  const cases: Array<[string, Partial<RoundRequestOptions>]> = [
    ["tools of every kind", {}],
    ["a long window and an older thinking budget", { model: "claude-sonnet-4-5[1m]", effort: "medium", tools: () => CODING_TOOLS }],
    ["no system prompt", { system: undefined }],
  ];
  for (const [what, over] of cases) {
    test(`${what}: the same request as the server's own, so it reads the prefix the turn cached`, async () => {
      const token = (await getAccessToken())!;
      const mine = turn("ok", over);
      const untouched = JSON.stringify(mine.history);
      const before = await sentBy(() => pingPromptCache(mine, token, home), false);
      const hosted = await sentBy(() => pingFromHost(mine, home), false);
      expect(firstDifference(hosted.body, before.body)).toBeNull();
      expect(hosted).toEqual(before);
      expect(JSON.stringify(mine.history)).toBe(untouched);
    }, 30_000);
  }

  // The tool list is long enough to arrive in several chunks, and its length decides where they end.
  test("the fake API records a character cut across two chunks as it was sent", async () => {
    const body = Buffer.from(JSON.stringify({ messages: [{ role: "user", content: "SCEN:ok a — b" }] }));
    const cut = body.indexOf("—") + 1;
    const from = fake.requests.length;
    await new Promise<void>((resolve, reject) => {
      const req = request(`${fake.baseUrl}/v1/messages`, { method: "POST" }, (res) => { res.resume().on("end", resolve); });
      req.on("error", reject);
      req.write(body.subarray(0, cut));
      setTimeout(() => req.end(body.subarray(cut)), 50);
    });
    expect(JSON.stringify(fake.requests[from]!.body)).toBe(body.toString());
  }, 30_000);

  test("it says what it read, and a refusal rejects with the reason", async () => {
    const token = (await getAccessToken())!;
    const mine = turn("ok");
    expect(await pingFromHost(mine, home)).toMatchObject(await pingPromptCache(mine, token, home));
    await expect(pingFromHost(turn("refused"), home)).rejects.toThrow("THE-REQUEST-IS-BROKEN");
  }, 30_000);
});
