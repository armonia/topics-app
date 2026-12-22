/**
 * A REQUEST THAT NEVER GETS ITS HEADERS DOES NOT HOLD THE TURN FOREVER.
 *
 * ── The defect (2026-11-11 23:07, topic:fe68802e) ───────────────────────────
 * A Discord turn ran for 40+ minutes without a single round. Its turn host
 * held a socket in SYN_SENT towards Switchboard (127.0.0.1:3336), which kept
 * answering everyone else in 0.6 s. `streamOnce` called `fetch` with the
 * turn's Stop signal and nothing else, so a connection that never answered was
 * waited on until someone pressed Stop; the route kept extending its own
 * deadlines because the host process was alive.
 *
 * Reproduced with a local TCP server that accepts the connection and never
 * writes a byte. That socket is ESTABLISHED, not SYN_SENT, and it does not
 * need to be: the timer aborts the fetch whatever the socket's state, and the
 * real `fetch` runs against it (no fake), through `ANTHROPIC_BASE_URL`.
 *
 * The account engine's status is served by a second local server
 * (`TOPICS_SWITCHBOARD_URL`): a hold it logged for the request is a wait, not
 * a dead socket.
 * @covers CHAT-REL-09
 */
import { describe, expect, test, beforeAll, afterAll, beforeEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { runAgentTurn, type AgentMessage } from "./agent-loop";
import { engineHoldUntil, engineJustGaveUp } from "./base-url";
import type { StreamHandler } from "../types";
import { ApiHeadersTimeoutError, ApiHttpError, MAX_HEADERS_TIMEOUTS, retryRound, type RetryPolicy } from "./retry";

const saved = {
  HOME: process.env.HOME,
  TOPICS_CREDENTIALS_KEYCHAIN: process.env.TOPICS_CREDENTIALS_KEYCHAIN,
  ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
  TOPICS_SWITCHBOARD_URL: process.env.TOPICS_SWITCHBOARD_URL,
};
let homeDir: string;
let ws: string;
let silent: { port: number; stop: (force?: boolean) => void };
let connections = 0;
/** The account engine's dashboard: `recentEvents`, as Switchboard's `/api/proxy-status`. */
let engine: ReturnType<typeof Bun.serve>;
let engineEvents: Array<{ type: string; ts: number; until?: number }> = [];
/** How long the engine takes to answer its status. */
let engineDelayMs = 0;
/** When > 0, every request that reaches an API logs a hold of this length, as the engine does when it parks one. */
let holdForMs = 0;
/** An API that answers, after `answerAfterMs`, with a stream whose deltas take `bodyMs` (or with `answerStatus`). */
let slowApi: ReturnType<typeof Bun.serve>;
let answerAfterMs = 0;
let bodyMs = 0;
let answerStatus = 200;
/** Statuses for the next requests, one each, before `answerStatus` applies again. */
let nextStatuses: number[] = [];
/** When true, a 429 is the engine giving up on its hold: it logs `cap-exhausted` first, as Switchboard does. */
let exhaustOn429 = false;
let slowRequests = 0;

function parkedByEngine(): void {
  if (holdForMs > 0) engineEvents.unshift({ type: "cap-hold", ts: Date.now(), until: Date.now() + holdForMs });
}

const okEvents = [
  { type: "message_start", message: { usage: { input_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
  { type: "message_stop" },
];

const HEADERS_MS = 150;

function restore(key: keyof typeof saved) {
  if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
}

interface Ledger { errors: string[]; retries: string[]; aborted: number; done: number; text: string }

const ledger = (): Ledger => ({ errors: [], retries: [], aborted: 0, done: 0, text: "" });

function handler(reg: Ledger): StreamHandler {
  return {
    onTextDelta: (d: string) => { reg.text += d; },
    onToolStart: () => {},
    onToolResult: () => {},
    onDone: () => { reg.done++; },
    onError: (e: string) => { reg.errors.push(e); },
    onAborted: () => { reg.aborted++; },
    onRetry: (info) => { reg.retries.push(info.reason); },
  };
}

function turn(reg: Ledger, policy: RetryPolicy, signal?: AbortSignal) {
  const history: AgentMessage[] = [{ role: "user", content: "ciao" }];
  return runAgentTurn({
    model: "claude-haiku-4-5-20251001",
    history,
    toolContext: { workspace: ws },
    autonomy: "auto-apply",
    retryPolicy: policy,
    headersTimeoutMs: HEADERS_MS,
    signal,
  }, handler(reg));
}

describe("a round whose request never gets response headers", () => {
  beforeAll(() => {
    homeDir = mkdtempSync(join(tmpdir(), "native-headers-home-"));
    ws = mkdtempSync(join(tmpdir(), "native-headers-ws-"));
    mkdirSync(join(homeDir, ".claude"), { recursive: true });
    writeFileSync(
      join(homeDir, ".claude", ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "tok", refreshToken: "r", expiresAt: Date.now() + 3_600_000 } }),
    );
    process.env.HOME = homeDir;
    delete process.env.TOPICS_CREDENTIALS_KEYCHAIN;
    // Accepts every connection, reads the request, never answers.
    silent = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { open() { connections++; parkedByEngine(); }, data() {} },
    });
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${silent.port}`;
    engine = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch() { await Bun.sleep(engineDelayMs); return Response.json({ recentEvents: engineEvents.slice(0, 20) }); },
    });
    process.env.TOPICS_SWITCHBOARD_URL = `http://127.0.0.1:${engine.port}`;
    slowApi = Bun.serve({
      hostname: "127.0.0.1", port: 0, idleTimeout: 30,
      async fetch() {
        slowRequests++;
        parkedByEngine();
        await Bun.sleep(answerAfterMs);
        const status = nextStatuses.shift() ?? answerStatus;
        if (status === 429 && exhaustOn429) engineEvents.unshift({ type: "cap-exhausted", ts: Date.now() });
        if (status !== 200) {
          return Response.json({ type: "error", error: { type: "rate_limit_error", message: "Usage cap reached" } }, { status });
        }
        const gap = bodyMs / okEvents.length;
        const stream = new ReadableStream({
          async start(c) {
            for (const e of okEvents) {
              c.enqueue(new TextEncoder().encode(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`));
              await Bun.sleep(gap);
            }
            c.close();
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      },
    });
  });

  afterAll(() => {
    silent.stop(true);
    engine.stop(true);
    slowApi.stop(true);
    restore("TOPICS_SWITCHBOARD_URL");
    restore("HOME");
    restore("TOPICS_CREDENTIALS_KEYCHAIN");
    restore("ANTHROPIC_BASE_URL");
    for (const d of [homeDir, ws]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* scratch */ } }
  });

  beforeEach(() => {
    engineEvents = [];
    engineDelayMs = 0;
    holdForMs = 0;
    answerAfterMs = 0;
    bodyMs = 0;
    answerStatus = 200;
    nextStatuses = [];
    exhaustOn429 = false;
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${silent.port}`;
  });

  test("is retried on a new connection and then closes with an error instead of hanging", async () => {
    const reg = ledger();
    const before = connections;
    const policy: RetryPolicy = { maxAttempts: 28, baseMs: 1, capMs: 4, jitter: () => 1 };
    const started = Date.now();
    let message = "";
    await turn(reg, policy).catch((e: Error) => { message = e.message; });
    const elapsed = Date.now() - started;

    // Each attempt waited about HEADERS_MS, and the round stopped after the
    // allowed number of timeouts, not after the policy's 28 attempts.
    expect(elapsed).toBeLessThan(5_000);
    expect(message).toContain("no response headers");
    expect(message).toContain(`retried ${MAX_HEADERS_TIMEOUTS - 1} times`);
    expect(reg.retries).toEqual(Array(MAX_HEADERS_TIMEOUTS - 1).fill("network"));
    expect(connections - before).toBe(MAX_HEADERS_TIMEOUTS);
    // Not a Stop: nothing reported the turn as cancelled.
    expect(reg.aborted).toBe(0);
    expect(reg.done).toBe(0);
  }, 15_000);

  test("a Stop while waiting for headers closes the fetch at once and is not a timeout", async () => {
    const reg = ledger();
    const before = connections;
    const stop = new AbortController();
    const policy: RetryPolicy = { maxAttempts: 4, baseMs: 1, capMs: 4, jitter: () => 1 };
    let stoppedAt = 0;
    let err: unknown;
    // Stop only once the server has seen the connection: under load a fixed delay can abort the fetch before it connects.
    const poll = setInterval(() => {
      if (connections > before) { clearInterval(poll); stoppedAt = Date.now(); stop.abort("user"); }
    }, 5);
    await turn(reg, policy, stop.signal).catch((e) => { err = e; });
    // The Stop closes the fetch itself: it does not wait for the headers timer.
    expect(Date.now() - stoppedAt).toBeLessThan(HEADERS_MS * 0.8);
    expect(err).not.toBeInstanceOf(ApiHeadersTimeoutError);
    expect(String((err as Error | undefined)?.message ?? "")).not.toContain("no response headers");
    expect(reg.retries).toEqual([]);
    expect(connections - before).toBe(1);
  }, 15_000);

  test("a Stop that lands after the timer fired, before the fetch let go, is still a Stop", async () => {
    // A fake fetch that rejects 100 ms after its signal aborts: the timer
    // fires first, the Stop lands while the fetch is still letting go.
    const realFetch = globalThis.fetch;
    const warnings: string[] = [];
    const realWarn = console.warn;
    console.warn = (...a: unknown[]) => { warnings.push(a.map(String).join(" ")); };
    globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
      if (!String(url).endsWith("/v1/messages")) return realFetch(url, init);
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => setTimeout(() => reject(new Error("aborted")), 100));
      });
    }) as typeof fetch;
    try {
      const reg = ledger();
      const stop = new AbortController();
      setTimeout(() => stop.abort("user"), HEADERS_MS + 60);
      let err: unknown;
      await turn(reg, { maxAttempts: 4, baseMs: 1, capMs: 4, jitter: () => 1 }, stop.signal).catch((e) => { err = e; });
      expect(err).not.toBeInstanceOf(ApiHeadersTimeoutError);
      expect(reg.retries).toEqual([]);
      expect(warnings.some((w) => w.includes("no response headers"))).toBe(false);
    } finally {
      globalThis.fetch = realFetch;
      console.warn = realWarn;
    }
  }, 15_000);

  test("headers that arrive in time free the body from the timer: a stream longer than it is not cut", async () => {
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${slowApi.port}`;
    bodyMs = HEADERS_MS * 4;
    const reg = ledger();
    await turn(reg, { maxAttempts: 2, baseMs: 1, capMs: 4, jitter: () => 1 });
    expect(reg.retries).toEqual([]);
    expect(reg.done).toBe(1);
    expect(reg.text).toBe("ok");
  }, 15_000);

  test("headers that arrive while the engine is being asked are not cut by its answer", async () => {
    // The timer fires, the engine takes longer to answer than the API: the late "no hold" must not cut the body.
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${slowApi.port}`;
    answerAfterMs = HEADERS_MS + 80;
    engineDelayMs = 400;
    bodyMs = 900;
    const reg = ledger();
    await turn(reg, { maxAttempts: 2, baseMs: 1, capMs: 4, jitter: () => 1 });
    expect(reg.retries).toEqual([]);
    expect(reg.done).toBe(1);
    expect(reg.text).toBe("ok");
  }, 15_000);

  test("a request the engine parks is waited on, on the same socket, past the headers bound", async () => {
    // Switchboard parks a request while every account is capped: no header
    // until an account frees up. Cutting it would turn a wait into an error.
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${slowApi.port}`;
    holdForMs = HEADERS_MS * 6;
    answerAfterMs = HEADERS_MS * 4;
    const before = slowRequests;
    const reg = ledger();
    await turn(reg, { maxAttempts: 4, baseMs: 1, capMs: 4, jitter: () => 1 });
    expect(reg.retries).toEqual([]);
    expect(reg.done).toBe(1);
    expect(slowRequests - before).toBe(1);
  }, 15_000);

  test("the wait ends with the engine's hold: a socket that stays silent after it is cut", async () => {
    holdForMs = HEADERS_MS * 2;
    const before = connections;
    const started = Date.now();
    let message = "";
    await turn(ledger(), { maxAttempts: 28, baseMs: 1, capMs: 4, jitter: () => 1 }).catch((e: Error) => { message = e.message; });
    expect(message).toContain("no response headers");
    expect(connections - before).toBe(MAX_HEADERS_TIMEOUTS);
    // Each attempt waited about its hold plus one bound, not forever.
    expect(Date.now() - started).toBeLessThan(MAX_HEADERS_TIMEOUTS * (HEADERS_MS * 4) + 3_000);
  }, 15_000);

  test("a hold the engine logged before the request was sent does not extend it", async () => {
    // The setting, or a hold of someone else's earlier request, says nothing about this socket.
    engineEvents = [{ type: "cap-hold", ts: Date.now() - 30_000, until: Date.now() + 60_000 }];
    const started = Date.now();
    let message = "";
    await turn(ledger(), { maxAttempts: 28, baseMs: 1, capMs: 4, jitter: () => 1 }).catch((e: Error) => { message = e.message; });
    expect(message).toContain("no response headers");
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 15_000);

  test("a hold shorter than the bound still buys one bound past its end", async () => {
    // The engine let the request go at once; the answer is on its way. The
    // bound starts again from the end of the hold, not from the request.
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${slowApi.port}`;
    holdForMs = HEADERS_MS * 0.8;
    answerAfterMs = HEADERS_MS * 1.25;
    const before = slowRequests;
    const reg = ledger();
    await turn(reg, { maxAttempts: 4, baseMs: 1, capMs: 4, jitter: () => 1 });
    expect(reg.retries).toEqual([]);
    expect(reg.done).toBe(1);
    expect(slowRequests - before).toBe(1);
  }, 15_000);

  test("a 429 the engine did not give up on is a passing limit: retried as usual", async () => {
    // An account freed up, then hit a limit upstream: the next attempt may well pass.
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${slowApi.port}`;
    holdForMs = 60_000;
    answerAfterMs = HEADERS_MS * 2;
    nextStatuses = [429];
    const before = slowRequests;
    const reg = ledger();
    await turn(reg, { maxAttempts: 4, baseMs: 1, capMs: 4, jitter: () => 1 });
    expect(reg.retries.length).toBe(1);
    expect(reg.done).toBe(1);
    expect(slowRequests - before).toBe(2);
  }, 15_000);

  test("a 429 right after a hold that already ended is still a passing limit", async () => {
    // The hold of an earlier attempt, or of someone else, ended a moment ago: it says nothing about this 429.
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${slowApi.port}`;
    holdForMs = HEADERS_MS / 3;
    answerAfterMs = HEADERS_MS / 2;
    nextStatuses = [429];
    const before = slowRequests;
    const reg = ledger();
    await turn(reg, { maxAttempts: 4, baseMs: 1, capMs: 4, jitter: () => 1 });
    expect(reg.retries.length).toBe(1);
    expect(reg.done).toBe(1);
    expect(slowRequests - before).toBe(2);
  }, 15_000);

  test("a give-up the engine logged before this request does not end it", async () => {
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${slowApi.port}`;
    engineEvents = [{ type: "cap-exhausted", ts: Date.now() - 30_000 }];
    nextStatuses = [429];
    const reg = ledger();
    await turn(reg, { maxAttempts: 4, baseMs: 1, capMs: 4, jitter: () => 1 });
    expect(reg.retries.length).toBe(1);
    expect(reg.done).toBe(1);
  }, 15_000);

  test("holds other requests log after the bound fired do not stretch the wait", async () => {
    // The engine names no request in its holds: only what it said when the bound fired counts.
    holdForMs = HEADERS_MS;
    let others: ReturnType<typeof setInterval> | undefined;
    const othersStart = setTimeout(() => {
      others = setInterval(() => {
        engineEvents.unshift({ type: "cap-hold", ts: Date.now(), until: Date.now() + 30_000 });
      }, 40);
    }, HEADERS_MS + 60);
    const started = Date.now();
    let message = "";
    try {
      await turn(ledger(), { maxAttempts: 1, baseMs: 1, capMs: 4, jitter: () => 1 }).catch((e: Error) => { message = e.message; });
    } finally {
      clearTimeout(othersStart);
      clearInterval(others);
    }
    expect(message).toContain("no response headers");
    expect(Date.now() - started).toBeLessThan(HEADERS_MS * 3 + 2_000);
  }, 15_000);

  test("a 429 at the end of the engine's hold stops the round instead of parking another attempt", async () => {
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${slowApi.port}`;
    holdForMs = HEADERS_MS * 4;
    // The engine answers as its hold expires; a little early here, so a slow machine does not hit the cut first.
    answerAfterMs = HEADERS_MS * 3;
    answerStatus = 429;
    exhaustOn429 = true;
    // Another request parked later, with a later end: it must not turn the verdict into a passing limit.
    const other = setTimeout(() => {
      engineEvents.unshift({ type: "cap-hold", ts: Date.now(), until: Date.now() + 60_000 });
    }, HEADERS_MS * 2);
    const before = slowRequests;
    const reg = ledger();
    let message = "";
    await turn(reg, { maxAttempts: 28, baseMs: 1, capMs: 4, jitter: () => 1 }).catch((e: Error) => { message = e.message; });
    clearTimeout(other);
    expect(message).toContain("no account freed up");
    expect(reg.retries).toEqual([]);
    expect(slowRequests - before).toBe(1);
  }, 15_000);

  test("an address that is not on this machine never asks the local engine", async () => {
    engineEvents = [{ type: "cap-hold", ts: Date.now(), until: Date.now() + 60_000 }];
    process.env.ANTHROPIC_BASE_URL = "https://llm-gateway.example.invalid";
    expect(await engineHoldUntil(Date.now() - 1_000)).toBe(0);
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${silent.port}`;
    expect(await engineHoldUntil(Date.now() - 1_000)).toBeGreaterThan(Date.now());
    // A hold already over is still its end: the answer may be on its way.
    engineEvents = [{ type: "cap-hold", ts: Date.now(), until: Date.now() - 10 }];
    expect(await engineHoldUntil(Date.now() - 1_000)).toBeGreaterThan(0);
  });

  test("only the engine's give-up between our request and our 429 is its verdict on us", async () => {
    const now = Date.now();
    // Someone else's hold expired halfway through our long one: not ours.
    engineEvents = [{ type: "cap-exhausted", ts: now - 30_000 }];
    expect(await engineJustGaveUp(now - 60_000, now)).toBe(false);
    // Logged a second before our 429 arrived, read later on a slow machine: still ours.
    engineEvents = [{ type: "cap-exhausted", ts: now - 1_000 }];
    expect(await engineJustGaveUp(now - 60_000, now)).toBe(true);
    // Logged before our request was sent (beyond the clock slack): not ours, however fresh.
    expect(await engineJustGaveUp(now + 2_000, now + 2_500)).toBe(false);
    // Logged after our 429, while the engine was being read: not ours.
    engineEvents = [{ type: "cap-exhausted", ts: now + 3_000 }];
    expect(await engineJustGaveUp(now - 60_000, now)).toBe(false);
  });
});

describe("the count of header timeouts in a round", () => {
  test("is not reset by another failure in between: a stray 503 does not buy three more timeouts", async () => {
    const seq = [
      () => new ApiHeadersTimeoutError("no response headers"),
      () => new ApiHeadersTimeoutError("no response headers"),
      () => new ApiHttpError("overloaded", 503),
      () => new ApiHeadersTimeoutError("no response headers"),
      () => new ApiHeadersTimeoutError("no response headers"),
    ];
    let calls = 0;
    let message = "";
    await retryRound(async () => { throw seq[calls++]!(); }, {
      auth: { token: "t" },
      policy: { maxAttempts: 28, baseMs: 1, capMs: 2, jitter: () => 1 },
      renewToken: async () => null,
    }).catch((e: Error) => { message = e.message; });
    expect(calls).toBe(4);
    expect(message).toContain("no response headers");
  });
});
