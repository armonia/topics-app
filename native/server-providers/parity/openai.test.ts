/**
 * The OpenAI and configured-endpoint providers of Bun against `src/openai`, on
 * the same fake server: request bodies, headers and emitted events.
 *
 *   cargo build --release --manifest-path native/server-providers/Cargo.toml
 *   bun test ./native/server-providers/parity
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { OpenAIProvider } from "../../../server/providers/openai";
import { describeContextOverflow, OpenAICompatibleProvider } from "../../../server/providers/openai-compatible";
import type { StreamHandler } from "../../../server/providers/types";
import { bunAnswer, startDriver } from "./harness";

delete process.env.OPENAI_MODEL;
delete process.env.OPENAI_MAX_TOKENS;
process.env.NO_PROXY = process.env.no_proxy = "127.0.0.1,localhost";
const driver = startDriver();
const realFetch = globalThis.fetch;

// ---- the fake server ----

interface Scenario {
  status?: number;
  /** Text of the answer, or its network chunks. */
  chunks?: (string | Uint8Array)[];
  /** After the chunks: keep the connection open, or break it. */
  then?: "hang" | "break";
  models?: { status?: number; body: string };
}
let scenario: Scenario = {};
let seen: { method: string; path: string; auth: string | null; type: string | null; body: string }[] = [];

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    seen.push({ method: request.method, path, auth: request.headers.get("authorization"), type: request.headers.get("content-type"), body: await request.text() });
    if (path.endsWith("/models")) return new Response(scenario.models?.body ?? "{}", { status: scenario.models?.status ?? 200 });
    const chunks = [...(scenario.chunks ?? [])];
    const after = scenario.then;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = chunks.shift();
        if (next !== undefined) {
          await Bun.sleep(1);
          controller.enqueue(typeof next === "string" ? new TextEncoder().encode(next) : next);
        } else if (after === "hang") await new Promise(() => {});
        else if (after === "break") { await Bun.sleep(20); controller.error(new Error("broken")); }
        else controller.close();
      },
    });
    return new Response(body, { status: scenario.status ?? 200, headers: { "Content-Type": "text/event-stream" } });
  },
});
const base = `http://127.0.0.1:${server.port}/v1`;

beforeAll(() => {
  globalThis.fetch = Object.assign(
    (input: Parameters<typeof fetch>[0], init?: RequestInit) => realFetch(String(input).replace("https://api.openai.com/v1", base), init),
    { preconnect: () => {} },
  ) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
  server.stop(true);
  driver.stop();
});

// ---- the two sides ----

function recorder() {
  const events: Record<string, unknown>[] = [];
  const push = (e: Record<string, unknown>) => events.push(JSON.parse(JSON.stringify(e)));
  const handler: StreamHandler = {
    onTextDelta: (text, fullText) => push({ type: "textDelta", text, fullText }),
    onToolStart: (toolCallId, name, args) => push({ type: "toolStart", toolCallId, name, args }),
    onToolResult: () => {},
    onContextSize: (tokens, model, windowTokens) => push({ type: "contextSize", tokens, model, windowTokens }),
    onCallUsage: (usage) => push({ type: "callUsage", usage }),
    onDone: (message) => push({ type: "done", message }),
    onError: (error) => push({ type: "error", error }),
    onAborted: (message) => push({ type: "aborted", message }),
  };
  return { handler, events };
}

const OPENAI = { kind: "openai", apiKey: "test-key" };
const endpoint = (over: Record<string, unknown> = {}) => ({ id: "box", label: "Local box", baseUrl: base, auth: "none", includeUsage: true, ...over });
type Target = { kind: string; apiKey?: string; model?: string; maxTokens?: number; endpoint?: ReturnType<typeof endpoint>; token?: string; settings?: { model?: string; maxTokens?: number } };

function bunProvider(target: Target) {
  const p = target.kind === "openai"
    ? new OpenAIProvider({ type: "openai", apiKey: target.apiKey ?? "", model: target.model, maxTokens: target.maxTokens })
    : new OpenAICompatibleProvider({ type: "openai-compatible", endpoint: target.endpoint as never, token: target.token });
  p.start();
  return p;
}
function setSettings(target: Target) {
  for (const [name, value] of [["OPENAI_MODEL", target.settings?.model], ["OPENAI_MAX_TOKENS", target.settings?.maxTokens]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = String(value);
  }
}
const rustInput = (target: Target, more: Record<string, unknown>) => ({ ...target, baseUrl: target.kind === "openai" ? base : undefined, ...more });

/** One turn on each side: the same events and the same requests. */
async function sameTurn(target: Target, how: Scenario, extra: { options?: Record<string, unknown>; abortAfterMs?: number; probeFirst?: boolean; message?: string } = {}) {
  scenario = how;
  setSettings(target);
  const message = extra.message ?? "Hello";
  seen = [];
  const p = bunProvider(target);
  const out = recorder();
  if (extra.probeFirst) await p.listModels();
  const turn = p.sendChat("s", message, out.handler, extra.options as never);
  if (extra.abortAfterMs !== undefined) {
    await Bun.sleep(extra.abortAfterMs);
    await p.abort("s");
  }
  const bunRun = !!(await turn).runId;
  const bunRequests = seen;
  seen = [];
  const rust = await driver.ask("openai.send", rustInput(target, { ...extra, message }));
  expect({ how, ...rust }).toEqual({ how, ok: { events: out.events, run: bunRun } });
  expect(seen).toEqual(bunRequests);
  return out.events;
}

const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const delta = (content: string) => frame({ choices: [{ delta: { content } }] });
const finish = (reason = "stop") => frame({ choices: [{ delta: {}, finish_reason: reason }] });
const DONE = "data: [DONE]\n\n";
const toolDelta = (value: unknown) => frame({ choices: [{ delta: { tool_calls: [value] } }] });
const usage = (prompt_tokens: unknown, completion_tokens: unknown) => frame({ choices: [], usage: { prompt_tokens, completion_tokens } });
const TOOLS = [{ name: "browser_navigate", description: "Go", input_schema: { type: "object", properties: { url: { type: "string" } } } }, { name: "bare", input_schema: { type: "object" } }];

const split = (text: string, size: number) => {
  const bytes = new TextEncoder().encode(text);
  return Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) => bytes.slice(i * size, (i + 1) * size));
};

const FRAGMENTED = `${delta("Caffè ☕ 🎉")}${toolDelta({ index: 1, id: "call-b", function: { name: "bare", arguments: "" } })}${toolDelta({ index: 0, id: "call-a" })}${toolDelta({ index: 0, function: { name: "browser_", arguments: '{"url":' } })}${toolDelta({ index: 0, function: { name: "navigate", arguments: '"https://example.test"}' } })}${toolDelta({ index: -1, id: "x" })}${toolDelta({ index: 0.5 })}${toolDelta("junk")}${finish("tool_calls")}${finish("tool_calls")}${DONE}`;

const STREAMS: Scenario[] = [
  { chunks: split(FRAGMENTED.replaceAll("\n", "\r\n"), 3) },
  { chunks: [`${delta("Partial")}${frame({ error: { code: "invalid_api_key", message: "secret" } })}${DONE}`] },
  { chunks: [frame({ error: { type: "insufficient_quota" } })] },
  { chunks: [frame({ error: { code: null, type: "rate_limit_exceeded" } })] },
  { chunks: [frame({ error: "boom" }), DONE] },
  { chunks: [frame({ error: false }), frame({ error: "" }), delta("fine"), finish(), DONE] },
  { chunks: [delta("Partial"), "data: {broken json}\n\n", DONE] },
  { chunks: [delta("Truncated")] },
  { chunks: [] },
  { chunks: [delta("Ready"), `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}`] },
  { chunks: ["\ufeffdata:", JSON.stringify({ choices: [{ delta: { refusal: "no", content: "" } }] }), "\n\n: comment\nevent: x\n", "data: [DONE]\n\n", delta("after done")] },
  { chunks: ["data: {\ndata: \"choices\": []}\n\n", finish(), DONE] },
  { chunks: [new Uint8Array([...new TextEncoder().encode('data: {"choices":[{"delta":{"content":"a'), 0xff, 0xc3]), new TextEncoder().encode('b"}}]}\n\n'), finish()] },
  { chunks: [toolDelta({ index: 0, id: "a", function: { name: "t", arguments: "{\"cut" } }), finish("tool_calls"), DONE] },
  { chunks: [toolDelta({ index: 0, id: "a", function: { name: "t", arguments: "[1]" } }), finish("tool_calls"), DONE] },
  { chunks: [toolDelta({ index: 0, function: { name: "t", arguments: "{}" } }), finish("tool_calls"), DONE] },
  { chunks: [toolDelta({ index: 0, id: "a", function: { name: "t", arguments: "{}" } }), finish("stop"), DONE] },
  { chunks: [usage(11, 1), usage(11, 2), usage(11, 3), finish(), DONE] },
  { chunks: [usage(11, 1), usage(0, 1), usage(0, 1), usage("9", null), finish(), DONE] },
  { chunks: [usage(11, 0), usage(0, 7), DONE] },
  { chunks: [usage(11, 3)], then: "break" },
  { chunks: [delta("x")], then: "break" },
];

const STATUSES: Scenario[] = [401, 403, 404, 429, 500, 503, 418, 204].map((status) => ({ status, chunks: status === 204 ? [] : ["do not show this"] }));

describe("the built-in OpenAI provider", () => {
  test("streams, tool calls and every way a stream fails", async () => {
    for (const how of STREAMS) await sameTurn(OPENAI, how);
  });

  test("an answer that is not a success", async () => {
    for (const how of STATUSES) await sameTurn(OPENAI, how);
  });

  test("model, limits, history, tools, missing key and abort", async () => {
    const ok = { chunks: [delta("Ready"), finish(), DONE] };
    const history = [{ role: "system", content: "ctx" }, { role: "user", content: "a \u2028 \"q\"" }, { role: "assistant", content: "b" }];
    await sameTurn(OPENAI, ok, { options: { model: "o3", history, tools: TOOLS } });
    await sameTurn({ ...OPENAI, model: "gpt-4.1", maxTokens: 100 }, ok, { options: { tools: [] } });
    await sameTurn({ ...OPENAI, maxTokens: -5 }, ok);
    await sameTurn({ ...OPENAI, maxTokens: 1.5 }, ok);
    await sameTurn({ ...OPENAI, model: "gpt-4.1", maxTokens: 100, settings: { model: "gpt-4o-mini", maxTokens: 55 } }, ok);
    await sameTurn({ kind: "openai", apiKey: "" }, ok);
    expect((await sameTurn(OPENAI, { chunks: [delta("x")], then: "hang" }, { abortAfterMs: 150 })).at(-1)).toEqual({ type: "aborted" });
  });

  test("streamHTTP", async () => {
    setSettings(OPENAI);
    const messages = [{ role: "user", content: "hi" }];
    for (const [target, how] of [
      [OPENAI, { chunks: [delta("a"), DONE] }],
      [OPENAI, { status: 401, chunks: ["secret"] }],
      [OPENAI, { status: 500 }],
      [{ kind: "openai", apiKey: "" }, {}],
    ] as [Target, Scenario][]) {
      scenario = how;
      seen = [];
      const answer = await (bunProvider(target) as OpenAIProvider).streamHTTP(messages as never);
      const bun = {
        status: answer.status,
        headers: Object.fromEntries(["content-type", "cache-control", "connection"].flatMap((h) => (answer.headers.get(h) ? [[h, answer.headers.get(h)]] : []))),
        body: await answer.text(),
      };
      const bunRequests = seen;
      seen = [];
      expect(await driver.ask("openai.streamHttp", rustInput(target, { messages }))).toEqual({ ok: bun });
      expect(seen).toEqual(bunRequests);
    }
  });
});

/** complete(): the same result (or the same thrown message) and the same request. */
async function sameCompletion(target: Target, how: Scenario, options?: Record<string, unknown>) {
  scenario = how;
  setSettings(target);
  const messages = [{ role: "system", content: "s" }, { role: "user", content: "Name" }];
  seen = [];
  const bun = await bunAnswer(() => bunProvider(target).complete(messages as never, options));
  const bunRequests = seen;
  seen = [];
  const rust = await driver.ask("openai.complete", rustInput(target, { messages, options }));
  // A body that is not JSON: the engine's parser words its own sentence, so both only have to say it.
  const unreadable = (a: unknown) => JSON.parse(JSON.stringify(a).replace(/JSON Parse error: [^}]*?"(?=[},])|Failed to parse JSON"/, 'unreadable body"'));
  expect({ how, ...unreadable(rust) }).toEqual({ how, ...unreadable(bun) });
  expect(seen).toEqual(bunRequests);
}

const ANSWERS: Scenario[] = [
  { chunks: [JSON.stringify({ choices: [{ message: { content: "Named" } }], usage: { prompt_tokens: 7, completion_tokens: 2 } })] },
  { chunks: [JSON.stringify({ choices: [{ message: { content: 5 } }], usage: { prompt_tokens: 0, completion_tokens: 0 } })] },
  { chunks: [JSON.stringify({ choices: "no", usage: [] })] },
  { chunks: ["[1,2]"] },
  { chunks: ["null"] },
  { chunks: ["not json"] },
  { status: 429, chunks: ["x"] },
  { status: 400, chunks: ["the request exceeds the available context size, maximum is 4096"] },
];

test("complete on both providers", async () => {
  for (const how of ANSWERS) {
    await sameCompletion(OPENAI, how);
    await sameCompletion({ kind: "compatible", endpoint: endpoint({ modelFilter: ["local"], contextWindows: { local: 1234567 } }) }, how);
  }
  await sameCompletion({ kind: "openai", apiKey: "" }, {});
  await sameCompletion(OPENAI, ANSWERS[0]!, { model: "o3-mini" });
});

describe("a configured endpoint", () => {
  const target = (over: Record<string, unknown> = {}, token?: string): Target => ({ kind: "compatible", endpoint: endpoint({ modelFilter: ["local"], ...over }), token });

  test("streams, usage and failures", async () => {
    for (const how of STREAMS) await sameTurn(target(), how);
    for (const how of STATUSES) await sameTurn(target(), how);
  });

  test("windows, usage request, token, tools, abort, timeout and refusals", async () => {
    const ok = { chunks: [usage(20, 4), delta("Ready"), finish(), DONE] };
    await sameTurn(target({ includeUsage: false }), ok);
    await sameTurn(target({ contextWindows: { local: 200000 } }), ok, { options: { tools: TOOLS } });
    await sameTurn(target({ contextWindows: { local: 100 } }), ok);
    await sameTurn(target({ auth: "bearer" }, "t0ken"), ok);
    await sameTurn(target({ auth: "bearer" }), ok);
    await sameTurn(target({ contextWindows: { local: 9000 } }), { status: 400, chunks: ["prompt is too long"] });
    await sameTurn(target(), { status: 400, chunks: ["context length exceeded"] });
    await sameTurn(target(), { chunks: [usage(11, 3)], then: "hang" }, { abortAfterMs: 150 });
    await sameTurn(target({ timeoutMs: 200 }), { chunks: [delta("x")], then: "hang" });
    await sameTurn(target({ baseUrl: "http://127.0.0.1:1/v1" }), ok);
    await sameTurn(target({ baseUrl: "http://169.254.169.254/v1" }), ok);
    await sameTurn({ kind: "compatible", endpoint: endpoint() }, { ...ok, models: { body: JSON.stringify({ data: [{ id: "served", meta: { n_ctx: 8000 } }] }) } }, { probeFirst: true });
    await sameCompletion(target({ baseUrl: "http://127.0.0.1:1/v1" }), {});
    await sameCompletion(target({ timeoutMs: 200 }), { then: "hang" });
  });

  test("overflow sentences", async () => {
    for (const raw of ["", "context", "context exceeded", "too many tokens", "maximum context is 1", "exceeds", "unrelated too long"]) {
      for (const window of [undefined, 0, 999, 1000, 200000, 12345678]) {
        expect(await driver.ask("openai.overflow", { raw, model: "m", window })).toEqual(await bunAnswer(() => describeContextOverflow(raw, "m", window) ?? null));
      }
    }
  });
});

test("diagnosis, catalog, default model and windows", async () => {
  const data = (items: unknown[]) => JSON.stringify({ data: items });
  const ids = ["gpt-4o", "o3", "o3", "gpt-4o-mini", "gpt-image-1", "gpt-4o-audio-preview", "gpt-realtime", "gpt-4o-transcribe",
    "gpt-4o-mini-tts", "gpt-5-codex", "gpt-5-pro", "gpt-3.5-turbo-instruct", "o3-pro-2025-06-10", "o3-deep-research", "text-embedding-3-large", "omni", null, 42];
  const catalogs: Scenario["models"][] = [
    { body: data([...ids.map((id) => ({ id })), null, "x"]) }, { body: data([]) }, { body: "{}" }, { body: "nope" }, { status: 401, body: "secret" }, { status: 403, body: "" }, { status: 500, body: "" },
    { body: data([{ id: "a", meta: { n_ctx: 4096 } }, { id: "b", meta: { n_ctx: 1.5 } }, { id: "a" }, { id: "c", meta: { n_ctx: "9" } }]) },
  ];
  const targets: Target[] = [
    OPENAI,
    { kind: "openai", apiKey: "" },
    { kind: "compatible", endpoint: endpoint() },
    { kind: "compatible", endpoint: endpoint({ modelFilter: ["b", "a"], contextWindows: { b: 10, a: 20 } }) },
    { kind: "compatible", endpoint: endpoint({ auth: "bearer" }) },
    { kind: "compatible", endpoint: endpoint({ auth: "bearer" }), token: "t" },
    { kind: "compatible", endpoint: endpoint({ baseUrl: "http://127.0.0.1:1/v1", modelFilter: ["kept"] }) },
    { kind: "compatible", endpoint: endpoint({ baseUrl: "http://169.254.169.254/v1" }) },
  ];
  setSettings(OPENAI);
  for (const models of catalogs) {
    for (const target of targets) {
      scenario = { models };
      seen = [];
      const p = bunProvider(target);
      const diagnostic = await p.diagnose();
      const bun = await bunAnswer(async () => ({
        diagnostic,
        models: await p.listModels(),
        defaultModel: p.defaultModel(),
        windows: p instanceof OpenAICompatibleProvider ? p.contextWindows() : {},
        connected: p.connected,
      }));
      const bunRequests = seen;
      seen = [];
      expect({ models, target, ...(await driver.ask("openai.catalog", rustInput(target, {}))) }).toEqual({ models, target, ...bun });
      expect(seen).toEqual(bunRequests);
    }
  }
});
