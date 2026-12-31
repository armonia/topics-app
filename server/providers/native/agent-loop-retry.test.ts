/**
 * A TRANSIENT FAILURE OF THE API IS NOT THE END OF THE TURN.
 *
 * ── The defect (2026-09-03, topic:9cb7c969) ─────────────────────────────────
 * Two turns in the same chat died within a second of Enter, and stayed dead:
 *   · 13:14:01.746 user message → 13:14:01.789 `⚠️ stream error:
 *     {"type":"overloaded_error"}`. The API answered 200 with the overload as
 *     the first SSE event.
 *   · 10:26:47.654 user message → 10:26:47.898 `⚠️ API 401: OAuth access token
 *     has been revoked`. The CLI had rotated the refresh token; the file on disk
 *     already had the new pair; the server kept using the old one.
 * `streamOnce` threw, nothing caught it, the chat got a ⚠️ and a Retry button
 * the person had to press by hand. Claude Code recovers from both without
 * anyone noticing.
 *
 * Driven against a fake `fetch` like the tests next door: each call gets the
 * next scripted answer, and the interesting cases (a 529, an overload inside a
 * 200, a token that changes under us) are scripts instead of outages to wait
 * for. The retry policy is measured in milliseconds so the suite stays fast.
 * @covers CHAT-REL-06
 */
import { describe, expect, test, beforeAll, afterAll, beforeEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { runAgentTurn, type AgentMessage } from "./agent-loop";
import { resetExhaustedAccountsForTests } from "../../../scripts/lib/auth/auth";
import type { StreamHandler } from "../types";
import type { RetryPolicy } from "./retry";
import { clearProviderHold, holdForApiDown, providerHold, resetProviderHoldStore } from "../../lib/provider-hold";

const HOME_VERA = process.env.HOME;
// Same as `runtime-default-safety.test.ts`: without clearing it, a
// `TOPICS_CREDENTIALS_KEYCHAIN=1` inherited from whoever launches `bun test`
// makes `readCredentials()` read the real Keychain token instead of the fake
// file under `homeDir`, and the 401-on-rotated-token case stops reproducing.
const KEYCHAIN_VERA = process.env.TOPICS_CREDENTIALS_KEYCHAIN;
let homeDir: string;
let ws: string;
let credentialsPath: string;
const realFetch = globalThis.fetch;

const FAST: RetryPolicy = { maxAttempts: 4, baseMs: 1, capMs: 4, jitter: () => 1 };

function sse(events: unknown[]): string {
  return events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
}

const healthyRound = sse([
  { type: "message_start", message: { usage: { input_tokens: 10 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "fatto" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
]);

/** The measured shape: a 200 whose first and only event is the overload. */
const overloadedInStream = sse([
  { type: "error", error: { details: null, type: "overloaded_error", message: "Overloaded" } },
]);

/** Same error, but AFTER the model had already said something. */
const overloadedAfterText = sse([
  { type: "message_start", message: { usage: { input_tokens: 10 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "sto per" } },
  { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
]);

type Scripted = Response | (() => Response) | Error;

interface Ledger {
  done: number;
  errors: string[];
  retries: Array<{ attempt: number; maxAttempts: number; delayMs: number; reason: string }>;
  aborted: number;
  text: string;
  authHeaders: string[];
}

function handler(reg: Ledger): StreamHandler {
  return {
    onTextDelta: (d) => { reg.text += d; },
    onToolStart: () => {},
    onToolResult: () => {},
    onDone: () => { reg.done++; },
    onError: (e: string) => { reg.errors.push(e); },
    onAborted: () => { reg.aborted++; },
    onRetry: (info) => { reg.retries.push(info); },
  };
}

function scriptFetch(answers: Scripted[], reg: Ledger) {
  let n = 0;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const h = (init?.headers ?? {}) as Record<string, string>;
    reg.authHeaders.push(h.authorization ?? "");
    const a = answers[Math.min(n++, answers.length - 1)]!;
    if (a instanceof Error) throw a;
    return typeof a === "function" ? a() : a;
  }) as unknown as typeof fetch;
  return () => n;
}

function ok(body: string) { return () => new Response(body, { status: 200 }); }
function status(code: number, headers?: Record<string, string>) {
  return () => new Response(JSON.stringify({ type: "error", error: { type: "x", message: `status ${code}` } }), { status: code, headers });
}

async function turn(reg: Ledger, opts: { signal?: AbortSignal; policy?: RetryPolicy } = {}) {
  const history: AgentMessage[] = [{ role: "user", content: "ciao" }];
  return runAgentTurn(
    {
      model: "claude-haiku-4-5-20251001",
      history,
      toolContext: { workspace: ws },
      autonomy: "auto-apply",
      retryPolicy: opts.policy ?? FAST,
      signal: opts.signal,
    },
    handler(reg),
  );
}

function fresh(): Ledger {
  return { done: 0, errors: [], retries: [], aborted: 0, text: "", authHeaders: [] };
}

function writeCredentialsFile(accessToken: string) {
  writeFileSync(
    credentialsPath,
    JSON.stringify({ claudeAiOauth: { accessToken, refreshToken: "r", expiresAt: Date.now() + 3_600_000 } }),
  );
}

describe("the native loop tries again when the API's failure is transient", () => {
  beforeAll(() => {
    homeDir = mkdtempSync(join(tmpdir(), "native-retry-home-"));
    ws = mkdtempSync(join(tmpdir(), "native-retry-ws-"));
    mkdirSync(join(homeDir, ".claude"), { recursive: true });
    credentialsPath = join(homeDir, ".claude", ".credentials.json");
    process.env.HOME = homeDir;
    delete process.env.TOPICS_CREDENTIALS_KEYCHAIN;
  });

  beforeEach(() => { writeCredentialsFile("token-A"); });

  afterAll(() => {
    globalThis.fetch = realFetch;
    if (HOME_VERA === undefined) delete process.env.HOME; else process.env.HOME = HOME_VERA;
    if (KEYCHAIN_VERA === undefined) delete process.env.TOPICS_CREDENTIALS_KEYCHAIN;
    else process.env.TOPICS_CREDENTIALS_KEYCHAIN = KEYCHAIN_VERA;
    for (const d of [homeDir, ws]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* scratch */ } }
  });

  test("overloaded_error inside a 200, then a healthy round: the turn finishes, one retry announced (the 13:14 case)", async () => {
    const reg = fresh();
    const calls = scriptFetch([ok(overloadedInStream), ok(healthyRound)], reg);
    const out = await turn(reg);
    expect(calls()).toBe(2);
    expect(out.turnEnd.end).toBe("end_turn");
    expect(reg.done).toBe(1);
    expect(reg.errors).toEqual([]);
    expect(reg.text).toBe("fatto");
    expect(reg.retries.length).toBe(1);
    expect(reg.retries[0]!.reason).toBe("stream overloaded_error");
    expect(reg.retries[0]!.attempt).toBe(1);
  });

  test("HTTP 529 twice, then healthy: two retries with growing waits", async () => {
    const reg = fresh();
    const calls = scriptFetch([status(529), status(529), ok(healthyRound)], reg);
    const out = await turn(reg);
    expect(calls()).toBe(3);
    expect(out.turnEnd.end).toBe("end_turn");
    expect(reg.errors).toEqual([]);
    expect(reg.retries.map((r) => r.reason)).toEqual(["API 529", "API 529"]);
    expect(reg.retries[1]!.delayMs).toBeGreaterThan(reg.retries[0]!.delayMs);
  });

  test("a round the API answers lifts the hold an API outage opened", async () => {
    // The hold walls this runtime's chats too (key `claude`), and only a
    // claude-code child streaming lifted it: a native chat cut by a reload
    // waited up to an hour past an API already answering it.
    resetProviderHoldStore();
    holdForApiDown();
    try {
      const reg = fresh();
      scriptFetch([ok(healthyRound)], reg);
      await turn(reg);
      expect(providerHold()).toBeNull();
    } finally {
      clearProviderHold();
      resetProviderHoldStore();
    }
  });

  test("a dropped connection before any byte is retried too", async () => {
    const reg = fresh();
    const calls = scriptFetch([new TypeError("fetch failed"), ok(healthyRound)], reg);
    const out = await turn(reg);
    expect(calls()).toBe(2);
    expect(out.turnEnd.end).toBe("end_turn");
    expect(reg.retries[0]!.reason).toBe("network");
  });

  test("retry-after is honoured as the floor of the wait", async () => {
    const reg = fresh();
    scriptFetch([status(429, { "retry-after": "0.05" }), ok(healthyRound)], reg);
    await turn(reg);
    expect(reg.retries[0]!.delayMs).toBeGreaterThanOrEqual(50);
  });

  // What follows are the failures the loop does NOT swallow. They leave by
  // exception, as before this change, and `provider.ts` turns them into
  // `onError`: the tests assert the sentence that reaches it.
  test("attempts run out: the error says how many were spent", async () => {
    const reg = fresh();
    const calls = scriptFetch([status(503)], reg);
    let msg = "";
    await turn(reg).catch((e: Error) => { msg = e.message; });
    expect(msg).toContain("API 503");
    expect(msg).toContain(`retried ${FAST.maxAttempts - 1} times`);
    expect(calls()).toBe(FAST.maxAttempts);
    expect(reg.done).toBe(0);
    expect(reg.retries.length).toBe(FAST.maxAttempts - 1);
  });

  test("a 400 is the request's fault: no retry, the error passes as it came", async () => {
    const reg = fresh();
    const calls = scriptFetch([status(400), ok(healthyRound)], reg);
    let msg = "";
    await turn(reg).catch((e: Error) => { msg = e.message; });
    expect(calls()).toBe(1);
    expect(reg.retries).toEqual([]);
    expect(msg).toContain("API 400");
    expect(msg).not.toContain("retried");
  });

  test("overloaded AFTER text was shown: not replayed, reported (a retry would print the text twice)", async () => {
    const reg = fresh();
    const calls = scriptFetch([ok(overloadedAfterText), ok(healthyRound)], reg);
    await expect(turn(reg)).rejects.toThrow("overloaded_error");
    expect(calls()).toBe(1);
    expect(reg.text).toBe("sto per");
    expect(reg.retries).toEqual([]);
  });

  test("401 on a token the CLI rotated under us: the file is re-read and the call repeated with the new token (the 10:26 case)", async () => {
    const reg = fresh();
    // The first call fails with 401 and, "meanwhile", another process writes
    // the new pair to disk: the file carries token-B by the time we look.
    const calls = scriptFetch([
      () => { writeCredentialsFile("token-B"); return new Response('{"type":"error","error":{"type":"authentication_error","message":"OAuth access token has been revoked."}}', { status: 401 }); },
      ok(healthyRound),
    ], reg);
    const out = await turn(reg);
    expect(calls()).toBe(2);
    expect(out.turnEnd.end).toBe("end_turn");
    expect(reg.errors).toEqual([]);
    expect(reg.authHeaders).toEqual(["Bearer token-A", "Bearer token-B"]);
    expect(reg.retries.length).toBe(1);
    expect(reg.retries[0]!.reason).toBe("API 401");
    expect(reg.retries[0]!.delayMs).toBe(0);
  });

  test("401 with the same token still on disk and a refresh that fails: one more attempt at most, then a clear sentence", async () => {
    const reg = fresh();
    // The refresh goes through the same fake fetch (the token endpoint) and is
    // refused: the refresh token is gone for real.
    const calls = scriptFetch([
      status(401),
      () => new Response('{"error":"invalid_grant"}', { status: 400 }),
      status(401),
    ], reg);
    let msg = "";
    await turn(reg).catch((e: Error) => { msg = e.message; });
    expect(msg).toContain("API 401");
    expect(msg).toContain("/login");
    // One API call, one refresh call: no loop.
    expect(calls()).toBe(2);
  });

  test("a token already past its margin, whose own refresh fails too: a clear sentence, no round attempted", async () => {
    const reg = fresh();
    // Expired per the clock (not via a live 401), and the refresh the loop
    // tries on its own dies with the refresh token itself gone: no message
    // round ever starts, so a scripted answer that would fail the test if
    // reached is enough to prove it.
    writeFileSync(
      credentialsPath,
      JSON.stringify({ claudeAiOauth: { accessToken: "token-A", refreshToken: "r", expiresAt: Date.now() - 60_000 } }),
    );
    const calls = scriptFetch([() => new Response('{"error":"invalid_grant"}', { status: 400 })], reg);
    const out = await turn(reg);
    expect(out.turnEnd.end).toBe("error");
    expect(calls()).toBe(1);
    expect(reg.errors.length).toBe(1);
    expect(reg.errors[0]).toContain("sessione Claude scaduta");
    expect(reg.errors[0]).toContain("/login");
  });

  test("Stop during the backoff: the turn ends as cancelled, not as an error, and no further call is made", async () => {
    const reg = fresh();
    const ac = new AbortController();
    const slow: RetryPolicy = { maxAttempts: 5, baseMs: 5_000, capMs: 5_000, jitter: () => 1 };
    const calls = scriptFetch([status(529)], reg);
    const p = turn(reg, { signal: ac.signal, policy: slow });
    await new Promise((r) => setTimeout(r, 20));
    ac.abort("user");
    await p.catch(() => undefined);
    expect(calls()).toBe(1);
    expect(reg.retries.length).toBe(1);
    expect(reg.errors).toEqual([]);
  });
});

describe("the native loop goes on with the next account when one is spent", () => {
  const creditBody = '{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}';
  const credit400 = () => new Response(creditBody, { status: 400 });
  let secondPath: string;

  function writeAccounts() {
    const live = Date.now() + 3_600_000;
    writeFileSync(credentialsPath, JSON.stringify({ claudeAiOauth: { accessToken: "token-A", refreshToken: "r-A", expiresAt: live } }));
    writeFileSync(secondPath, JSON.stringify({ anthropic_accounts: [{ access: "token-B", refresh: "r-B", expires: live }] }));
  }

  beforeAll(() => {
    homeDir = mkdtempSync(join(tmpdir(), "native-failover-home-"));
    ws = mkdtempSync(join(tmpdir(), "native-failover-ws-"));
    mkdirSync(join(homeDir, ".claude"), { recursive: true });
    mkdirSync(join(homeDir, ".jcode"), { recursive: true });
    credentialsPath = join(homeDir, ".claude", ".credentials.json");
    secondPath = join(homeDir, ".jcode", "auth.json");
    process.env.HOME = homeDir;
    delete process.env.TOPICS_CREDENTIALS_KEYCHAIN;
  });

  beforeEach(() => { resetExhaustedAccountsForTests(); writeAccounts(); });

  afterAll(() => {
    globalThis.fetch = realFetch;
    resetExhaustedAccountsForTests();
    if (HOME_VERA === undefined) delete process.env.HOME; else process.env.HOME = HOME_VERA;
    for (const d of [homeDir, ws]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* scratch */ } }
  });

  test("first account answers 400 credit balance, the second 200: the turn ends on the second and the first stays out", async () => {
    const reg = fresh();
    const calls = scriptFetch([credit400, ok(healthyRound), ok(healthyRound)], reg);
    const out = await turn(reg);
    expect(out.turnEnd.end).toBe("end_turn");
    expect(reg.text).toBe("fatto");
    expect(reg.errors).toEqual([]);
    expect(reg.authHeaders).toEqual(["Bearer token-A", "Bearer token-B"]);
    expect(reg.retries[0]!.delayMs).toBe(0);
    // The next turn does not even try the spent account.
    await turn(fresh());
    expect(calls()).toBe(3);
    expect(reg.authHeaders.at(-1)).toBe("Bearer token-B");
  });

  test("every account spent: one error naming them and the reset, no loop of attempts", async () => {
    const reg = fresh();
    const calls = scriptFetch([credit400], reg);
    let msg = "";
    await turn(reg).catch((e: Error) => { msg = e.message; });
    expect(calls()).toBe(2);
    expect(msg).toContain(".credentials.json");
    expect(msg).toContain("auth.json");
    expect(msg).toMatch(/resets at \d{4}-\d{2}-\d{2}T/);
    // A turn started now does not ask the API at all.
    const next = await turn(fresh());
    expect(calls()).toBe(2);
    expect(next.turnEnd).toMatchObject({ end: "error", cause: "rate-limit" });
  });
});
