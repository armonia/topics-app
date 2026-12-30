/**
 * The Rust engine (turn loop, compaction, history) against the Bun functions on
 * the same inputs, errors included, and one multi-round turn of both against the
 * same local fake model.
 *
 *   cargo build --manifest-path native/server-native-agent/Cargo.toml --bin driver_engine
 *   bun test ./native/server-native-agent/parity-engine.test.ts
 *
 * The driver asks this file for everything outside the engine, so both sides run
 * the same code there. Only the fake model listens, on 127.0.0.1.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync, crc32 } from "node:zlib";

import * as loop from "../../server/providers/native/agent-loop";
import * as comp from "../../server/providers/native/compaction";
import * as win from "../../server/providers/native/context-window";
import * as words from "../../server/providers/native/compaction-user-words";
import * as rehydrate from "../../server/providers/native/history-rehydrate";
import { nativeHistorySource } from "../../server/providers/native/history-source";
import * as repair from "../../server/providers/native/history-repair";
import * as retry from "../../server/providers/native/retry";
import * as longWindow from "../../server/providers/native/long-window";
import { getAccessToken, recoverAfter401, resetExhaustedAccountsForTests, switchAccountAfterExhaustion } from "../../server/providers/native/auth";
import { claudeCliUserAgent } from "../../server/providers/native/cli-user-agent";
import { anthropicMessagesUrl, workingDirectoryHeader } from "../../server/providers/native/base-url";
import { CODING_TOOLS, executeTool } from "../../server/providers/native/tools";
import { isDeferrableTool, runToolSearch, withDeferredMcp } from "../../server/providers/native/tool-deferral";
import { executeTopicsTool, isTopicsTool } from "../../server/providers/native/topics-tools";
import { executeMcpTool, isMcpTool } from "../../server/providers/native/mcp-fleet";
import { normalizeImage, pathFromImageCaption } from "../../server/providers/native/image-normalize";
import { decide } from "../../server/providers/native/permissions";
import { applyPromptCache } from "../../server/providers/prompt-cache";
import { detectUserInputRequest } from "../../server/providers/ask-user-detector";
import { extractPrimaryToolArg, PARTIAL_ARGS_EMIT_MS } from "../../server/providers/partial-tool-input";
import { modelMaxOutputTokens, thinkingConfigFor } from "../../server/lib/native-parity";
import { redactDeep, redactSecrets } from "../../server/lib/secret-redaction";
import { liftApiDownHold, providerHold } from "../../server/lib/provider-hold";
import { createDelegationTracker } from "../../server/lib/delegation-policy";
import { imageShapeFromBuffer } from "../../server/services/image-shape";
import { contextWindowFor } from "../../shared/context-window";
import { toolCallResultText } from "../../shared/lean-tool-call";
import { isCreditExhausted } from "../../shared/credit-exhausted";
import { startDriver, type Outside } from "./driver-engine";

type Msg = loop.AgentMessage;
const J = JSON.stringify;
/** Bun leaves the cache mark of the last request in the history; the next build strips it, so Rust never stores it. */
const unmarked = (h: unknown) => J(h, (k, v) => (k === "cache_control" ? undefined : v));
const clone = <T>(v: T): T => structuredClone(v);

// ── The outside world, the same for both sides ──────────────────────────────

let observed: ReturnType<typeof createDelegationTracker>;
let scripted: { hook?: (event: string, payload: any) => any; nudge?: boolean; token?: any } = {};
let storeRows: any[] | Error = [];

const outside: Outside = {
  thinkingConfig: (m, e) => thinkingConfigFor(m, e),
  modelMaxOutputTokens: (m) => modelMaxOutputTokens(m),
  applyPromptCache: (body: string, oneShot: boolean) => {
    const params = JSON.parse(body);
    applyPromptCache(params, { mode: oneShot ? "oneShot" : "conversation" });
    return J(params);
  },
  contextWindowFor: (m) => { const w = contextWindowFor(m); return w.known ? w.tokens : null; },
  imageSize: (head) => { const s = imageShapeFromBuffer(Buffer.from(head, "base64")); return s ? [s.width, s.height] : null; },
  redactSecrets: (t) => redactSecrets(t),
  redactDeep: (v) => redactDeep(v),
  toolCallResultText: (tc) => toolCallResultText(tc),
  isCreditExhausted: (s, b) => isCreditExhausted(s, b),
  detectUserInputRequest: (name, input) => detectUserInputRequest({ name, input }),
  extractPrimaryToolArg: (buf) => extractPrimaryToolArg(buf, { open: true }),
  partialArgsEmitMs: () => PARTIAL_ARGS_EMIT_MS,
  providerHeld: () => providerHold() != null,
  liftApiDownHold: () => liftApiDownHold(),
  getAccessToken: async () => scripted.token !== undefined ? scripted.token : await getAccessToken(),
  recoverAfter401: (t) => recoverAfter401(t),
  switchAccount: (t, u) => switchAccountAfterExhaustion(t, u),
  userAgent: () => claudeCliUserAgent(),
  messagesUrl: () => anthropicMessagesUrl(),
  workingDirectoryHeader: (w) => workingDirectoryHeader(w),
  engineHoldUntil: () => 0,
  engineJustGaveUp: () => false,
  saturationHold: () => null,
  releaseHoldIfFreed: () => null,
  codingTools: () => CODING_TOOLS,
  withDeferredMcp: (tools, history) => withDeferredMcp(tools, history),
  isDeferrableTool: (n) => isDeferrableTool(n),
  runToolSearch: (input, catalog) => runToolSearch(input, catalog),
  executeTool: (name, input, workspace) => executeTool(name, input, { workspace }),
  isTopicsTool: (n) => isTopicsTool(n),
  executeTopicsTool: (n, i, c) => executeTopicsTool(n, i, c),
  normalizeImage: (data, label) => normalizeImage(Buffer.from(data, "base64"), label),
  pathFromImageCaption: (t) => pathFromImageCaption(t),
  isMcpTool: (n) => isMcpTool(n),
  executeMcpTool: (n, i) => executeMcpTool(n, i),
  decide: (tool, input, level, cwd) => decide(tool, input, level, cwd ? { createdPaths: new Set<string>(), cwd } : { createdPaths: new Set<string>() }),
  hook: (event, payload) => scripted.hook?.(event, payload) ?? { ok: true },
  observe: (names, tokens) => scripted.nudge ? observed.observe(names, tokens) : null,
  loadActiveThread: () => storeRows instanceof Error ? { throws: storeRows.message } : storeRows,
};

let driver: ReturnType<typeof startDriver>;
const rust = async (op: string, ...args: unknown[]) => (await driver.run(op, args)).done;
const rustWith = async (op: string, args: unknown) => driver.run(op, args);

// ── Inputs ──────────────────────────────────────────────────────────────────

/** Deterministic noise (mulberry32). */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(Number(crc32(body)) >>> 0, 0);
  return Buffer.concat([len, body, crc]);
}
function png(width: number, height: number): string {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc(height * (width * 3 + 1));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}
const PNG = png(200, 100);

const WORDS = ["a", "è", "€", "😀", "x y", "\n", "\"q\"", "\u0001", "lorem ipsum ", "  ", "\ufeff", "𝔘"];
function text(r: () => number, max: number): string {
  const n = Math.floor(r() * max);
  let out = "";
  while (out.length < n) out += WORDS[Math.floor(r() * WORDS.length)]!.repeat(1 + Math.floor(r() * 20));
  return out;
}

/** A history with calls, long arguments, big results and images. */
function history(seed: number, rounds: number): Msg[] {
  const r = random(seed);
  const out: Msg[] = [{ role: "user", content: r() < 0.5 ? `do it ${text(r, 200)}` : [{ type: "text", text: `do it ${text(r, 200)}` }] }];
  for (let i = 0; i < rounds; i++) {
    const uses: loop.Block[] = Array.from({ length: 1 + Math.floor(r() * 2) }, (_, k) => ({
      type: "tool_use", id: `t${i}_${k}`, name: r() < 0.5 ? "write_file" : "read_file",
      input: { path: `f${i}`, content: text(r, r() < 0.3 ? 3000 : 100), list: r() < 0.3 ? [text(r, 400), 2] : [1], n: i, "7": "seven", done: true, nothing: null },
    }));
    out.push({ role: "assistant", content: r() < 0.5 ? uses : [{ type: "thinking", thinking: text(r, 100), signature: "sig" }, { type: "text", text: text(r, 300) }, ...uses] });
    out.push({
      role: "user",
      content: uses.map((u): loop.Block => {
        const k = r();
        const content = k < 0.15
          ? [{ type: "text", text: r() < 0.5 ? `${u.id}.png (200x100, image attached)` : J({ path: `/s/${u.id}.png` }) }, { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }]
          : k < 0.2 ? [{ type: "tool_reference", tool_name: "mcp__a__b" }]
          : text(r, r() < 0.2 ? 60_000 : 2000);
        return { type: "tool_result", tool_use_id: u.id, content, ...(r() < 0.1 ? { is_error: true } : {}) };
      }),
    });
    if (r() < 0.15) out.push({ role: "user", content: `also ${text(r, 500)}` });
  }
  return out;
}

const HISTORIES: Msg[][] = [[], history(1, 1), history(2, 3), history(3, 5), history(4, 9), history(5, 14), history(6, 30), history(7, 4), history(8, 12)];

const ENV_KEYS = ["HOME", "ANTHROPIC_BASE_URL", "TOPICS_CREDENTIALS_KEYCHAIN", "TOPICS_TOOL_SEARCH"] as const;
/** Nothing leaves the machine: the Bun side renews tokens and reads plan windows with `fetch`. */
const realFetch = globalThis.fetch;
const localOnly = ((input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input);
  return url.hostname === "127.0.0.1" ? realFetch(input, init) : Promise.reject(new Error(`no network in this test: ${url.host}`));
}) as typeof fetch;
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
let root: string;
let ws: string;

/** The fake model: each request takes the next scripted answer. */
type Reply = { status?: number; headers?: Record<string, string>; body: string; delayMs?: number };
let script: Reply[] = [];
let requests: Array<{ body: string; headers: Record<string, string> }> = [];
const fake = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const headers = Object.fromEntries(["authorization", "anthropic-beta", "anthropic-version", "content-type", "user-agent", "x-topics-cwd"]
      .flatMap((h) => (req.headers.get(h) == null ? [] : [[h, req.headers.get(h)!]])));
    requests.push({ body: await req.text(), headers });
    const next = script.shift() ?? { status: 500, body: "script over" };
    if (next.delayMs) await Bun.sleep(next.delayMs);
    return new Response(next.body, { status: next.status ?? 200, headers: next.headers });
  },
});

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "parity-engine-")));
  ws = join(root, "ws");
  mkdirSync(join(root, "home/.claude"), { recursive: true });
  mkdirSync(ws);
  writeFileSync(join(ws, "notes.txt"), "line one\nline due 😀\n");
  writeFileSync(join(root, "home/.claude/.credentials.json"), J({ claudeAiOauth: { accessToken: "tok-A", refreshToken: "r", expiresAt: Date.now() + 3_600_000 } }));
  globalThis.fetch = localOnly;
  process.env.HOME = join(root, "home");
  process.env.TOPICS_CREDENTIALS_KEYCHAIN = "0";
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${fake.port}`;
  resetExhaustedAccountsForTests();
  driver = startDriver(outside);
});
afterAll(() => {
  driver?.stop();
  fake.stop(true);
  globalThis.fetch = realFetch;
  for (const k of ENV_KEYS) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => { scripted = {}; script = []; requests = []; observed = createDelegationTracker(); });

// ── Pure functions ──────────────────────────────────────────────────────────

describe("long window, user words, repair", () => {
  test("long window", async () => {
    for (const id of ["claude-opus-5", "claude-opus-5[1m]", "x[1m]y", "[1m]"]) expect(await rust("splitLongWindow", id)).toEqual(longWindow.splitLongWindow(id));
    for (const b of [true, false]) expect(await rust("betaHeader", b)).toBe(longWindow.betaHeader(b));
    for (const [s, d] of [[400, "The LONG CONTEXT beta is not yet available " + "z".repeat(300)], [400, "nope"], [500, "long context beta"], [529, "😀".repeat(200)]] as const) {
      expect(await rust("spiegaErrore", s, d, "claude-haiku-4-5[1m]")).toBe(longWindow.spiegaErrore(s, d, "claude-haiku-4-5[1m]"));
    }
  });

  test("notices and the person's words", async () => {
    // Past the budget, past one message's own ceiling, with and without a date.
    const many = Array.from({ length: 40 }, (_, k) => ({ ...(k % 2 ? { at: "2026-12-25T18:03:09.000Z" } : {}), text: `${k} ${"è😀".repeat(k === 39 ? 3_000 : 300)}` }));
    for (const [n, w] of [[1, []], [12, [{ text: "a" }, { at: "2026-12-25T18:03:09.000Z", text: "b\nc" }]], [3, many]] as const) {
      for (const budget of [words.PERSON_WORDS_BUDGET, 2_000, 0]) expect(await rust("droppedNotice", n, w, budget)).toBe(words.droppedNotice(n, w, budget));
    }
    const msgs: Msg[] = [
      { role: "user", content: "  first  " }, { role: "assistant", content: "no" }, { role: "user", content: "x".repeat(299) + "😀😀" },
      { role: "user", content: [{ type: "tool_result", content: "r" }] }, { role: "user", content: [{ type: "text", text: " a " }, { type: "text", text: "b " }] },
      { role: "user", content: "\ufeff \n" }, { role: "user", content: "<system-reminder>x" }, { role: "user", content: words.MAX_TOKENS_RESUME_PROMPT },
    ];
    for (const m of [msgs, msgs.slice(0, 2), [], ...HISTORIES]) expect(await rust("wordsInHistory", m)).toEqual(words.wordsInHistory(m));
    const said = [{ text: "first" }, { text: "a" }, { text: "a" }, { text: "gone", at: "2026-01-01T00:00:00Z" }];
    expect(await rust("wordsNotIn", said, msgs)).toEqual(words.wordsNotIn(said, msgs));
    // The channels' envelope: a reply, a voice note with a picture, a guest, a job, an errand, an empty one.
    const channel = (place: string, from: string, text: string, before = "") =>
      `${before}(turno 7 · ${place} · now)\n\n<messaggio da=${from}>\n${text}\n</messaggio>`; // allow-italian: the envelope the channels write
    const relayed = [
      channel("discord · g", '"A (1)" proprietario="sì"', `[In risposta a questo messaggio: «${"q😀".repeat(200)}»]\n said `, "<chat-recente>\nx\n</chat-recente>\n\n"), // allow-italian: the envelope the channels write
      channel("whatsapp · p", '"A (1)" proprietario="sì"', "", "<allegati>\n- vocale /a.ogg\n  trascrizione: one\ntwo\n- immagine /b.png\n</allegati>\n\n"), // allow-italian: the envelope the channels write
      channel("discord · g", '"M (2)"', "logo"), channel("discord · g", '"(2)"', "x"), channel("discord · g", '"-"', "x"),
      channel("lavoro programmato, x", '"A (1)"', "x"), channel("discord · g", '"M (2)"', "(lavoro finito: x"), // allow-italian: the envelope the channels write
      "(turno 7 · discord · now)\n\n<messaggio da=\"M (2)\">\n</messaggio>", // allow-italian: the envelope the channels write
      channel("discord · g", '"M (2)"', "a\n2. b", `<conversazione-precedente>\n[user] ${channel("d", '"N (3)"', "old")}\n</conversazione-precedente>\n\n`), // allow-italian: the envelope the channels write
      channel("discord · g", '"M (2)"', "Il lavoro «x» che avevi lanciato è fallito."), // allow-italian: the errands the channels write
      channel("discord · g", '"M (2)"', "📞 (dalla telefonata con Jarvis) call Anna"), // allow-italian: the errands the channels write
      channel("discord · g", '"M (2)"', "[Ripresa di sistema, non scritto] go on"), // allow-italian: the errands the channels write
    ];
    const envelopes = relayed.map((content) => ({ role: "user", content, blocks: [{ kind: "dispatched-envelope" }] }));
    expect(await rust("personWordsOfThread", envelopes)).toEqual(words.personWordsOfThread(envelopes));
    const marked = relayed.map((content) => ({ role: "user", content, blocks: [{ kind: "dispatched-envelope", byPerson: true }] }));
    expect(await rust("personWordsOfThread", marked)).toEqual(words.personWordsOfThread(marked));
    const texts = relayed.map((text) => ({ text }));
    for (const budget of [words.PERSON_WORDS_BUDGET, 500, 0]) expect(await rust("droppedNotice", 1, texts, budget)).toBe(words.droppedNotice(1, texts, budget));
    const rows = [
      { role: "user", content: " typed ", timestamp: "2026-12-25T18:03:09.000Z" }, { role: "assistant", content: "no" },
      { role: "user", content: "report", blocks: [{ kind: "subagent-result", results: [] }] },
      { role: "user", content: "from a chat", blocks: [{ kind: "agent-message", route: {} }] },
      { role: "user", content: "steered", blocks: [{ kind: "steered" }] }, { role: "user", content: "by an agent", blocks: [{ kind: "steered", byAgent: true }] },
      { role: "user", content: "resume", blocks: [{ kind: "tool-budget-resume" }] }, { role: "user", content: "LAST TURN on `x`" },
      { role: "user", content: "  " },
    ];
    expect(await rust("personWordsOfThread", rows)).toEqual(words.personWordsOfThread(rows));
    expect(words.personWordsOfThread(rows).map((w) => w.text)).toEqual(["typed", "steered"]);
  });

  test("dangling tool calls", async () => {
    const cases: Msg[][] = [
      [],
      [{ role: "user", content: "q" }, { role: "assistant", content: [{ type: "tool_use", id: "a", name: "n", input: {} }] }],
      [{ role: "assistant", content: [{ type: "text", text: "t" }, { type: "tool_use", id: "a", name: "n", input: {} }] }, { role: "user", content: "x" }, { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "r" }] }],
      [{ role: "assistant", content: [{ type: "tool_use", id: "a", name: "n", input: {} }, { type: "tool_use", id: "b", name: "n", input: {} }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: "r" }] }],
      ...HISTORIES,
    ];
    for (const h of cases) {
      expect(await rust("orphanToolUseIds", h)).toEqual(repair.orphanToolUseIds(h));
      expect(await rust("pruneDanglingToolUses", h)).toBe(J(repair.pruneDanglingToolUses(h)));
    }
  });
});

describe("compaction", () => {
  test("thresholds, ratios, the refusal's numbers, clipping", async () => {
    for (const [w, calibrated, capTokens] of [[200000, true, null], [200000, false, 100000], [1_000_000, true, 120000], [200000, true, 0], [200000, true, 999999], [0, false, 5]] as const) {
      expect(await rust("compactionThresholds", w, calibrated, capTokens)).toEqual(comp.compactionThresholds(w, { calibrated, capTokens }));
    }
    for (const [c, t] of [[100, 30], [100, 1000], [100, 1], [0, 5], [5, 0]] as const) expect(await rust("charsPerTokenFrom", c, t)).toBe(comp.charsPerTokenFrom(c, t));
    for (const m of ["prompt is too long: 1000176 tokens > 1000000 maximum", "API 400: Prompt Is Too Long:5 token>3 maximum", "overloaded", "prompt is too long"]) {
      expect(await rust("promptTooLong", m)).toEqual(comp.promptTooLong(m));
    }
    for (const t of ["", "abc", "a".repeat(30), "ab😀".repeat(10), "😀".repeat(20)]) {
      for (const [h, l] of [[0, 0], [3, 3], [7, 2], [2, 7], [100, 1]] as const) expect(await rust("clipToolResult", t, h, l)).toBe(comp.clipToolResult(t, h, l));
    }
  });

  test("estimates and windows", async () => {
    for (const h of HISTORIES) {
      expect(await rust("estimateChars", h, 17)).toBe(comp.estimateChars(h, 17));
      for (const ratio of [4, 1.7, 0]) expect(await rust("estimateTokens", h, 100, ratio)).toBe(comp.estimateTokens(h, 100, ratio));
    }
    for (const m of ["claude-opus-5", "claude-opus-5[1m]", "claude-sonnet-4-1m", "claude-sonnet-5-5", "unknown-model", "opus", "gpt-4o"]) {
      expect(await rust("windowFor", m)).toBe(comp.windowFor(m));
    }
  });

  test("a cut with the record of the person's words, then a cut of what was cut", async () => {
    const prose: Msg[] = [{ role: "user", content: "request" }];
    for (let i = 0; i < 60; i++) {
      prose.push({ role: "assistant", content: `work ${i} ${"x".repeat(1_000)}` });
      prose.push({ role: "user", content: i % 3 ? `notice ${i}` : `wow ${i}` });
    }
    const personWords = [{ at: "2026-12-25T18:03:09.000Z", text: "request" }, ...Array.from({ length: 20 }, (_, i) => ({ text: `wow ${i * 3}` }))];
    for (const windowTokens of [20_000, 4_000]) {
      const o = { windowTokens, personWords };
      const once = comp.compact(clone(prose), o);
      expect(once.droppedMessages).toBeGreaterThan(0);
      expect(await rust("compact", prose, o)).toEqual({ ...once, messages: J(once.messages) });
      const tighter = { windowTokens: windowTokens / 4, personWords };
      const twice = comp.compact(clone(once.messages), tighter);
      expect(await rust("compact", once.messages, tighter)).toEqual({ ...twice, messages: J(twice.messages) });
      const budget = comp.compactToBudget(clone(prose), windowTokens, personWords);
      expect(await rust("compactToBudget", prose, windowTokens, personWords)).toEqual({ ...budget, messages: J(budget.messages) });
    }
  });

  test("compact over windows, ratios and ceilings", async () => {
    const options: Array<Parameters<typeof comp.compact>[1]> = [
      {}, { windowTokens: 200_000 }, { windowTokens: 20_000 }, { windowTokens: 4_000, charsPerToken: 2.2 }, { windowTokens: 100 },
      { windowTokens: 50_000, overheadChars: 40_000, compactAt: 0.2, compactTo: 0.1, clipAt: 0.85 }, { charsPerToken: 1.5 },
    ];
    let cut = 0;
    // `[]` is left out: over its ceiling, Bun's `clipTailResults` puts `undefined` in it and throws.
    for (const h of HISTORIES.filter((h) => h.length > 0)) {
      for (const o of options) {
        const bun = comp.compact(clone(h), o);
        cut += bun.droppedMessages;
        expect(await rust("compact", h, o ?? {})).toEqual({ ...bun, messages: J(bun.messages) });
        // Compacting what was compacted: the lightened arguments stay as they are.
        const again = comp.compact(clone(bun.messages), o);
        expect(await rust("compact", bun.messages, o ?? {})).toEqual({ ...again, messages: J(again.messages) });
      }
      for (const budget of [1000, 30_000]) {
        const bun = comp.compactToBudget(clone(h), budget);
        expect(await rust("compactToBudget", h, budget)).toEqual({ ...bun, messages: J(bun.messages) });
      }
    }
    expect(cut).toBeGreaterThan(0);
  });

  test("image budget and stripping", async () => {
    const image = (i: number, data: string): Msg => ({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: `i${i}`, content: [{ type: "text", text: `shot ${i}.png (1x1, image attached)` }, { type: "image", source: { type: "base64", media_type: "image/png", data } }] }],
    });
    const cases = [
      [], Array.from({ length: 20 }, (_, i) => image(i, "AAAA")), Array.from({ length: 23 }, (_, i) => image(i, "AAAA")),
      Array.from({ length: 4 }, (_, i) => image(i, "A".repeat(6 * 1024 * 1024))), HISTORIES[6]!,
    ];
    for (const h of cases) {
      const bun = comp.enforceImageHistoryBudget(h);
      expect(await rust("enforceImageHistoryBudget", h)).toEqual({ changed: bun !== h, messages: J(bun) });
      expect(await rust("stripAllImages", h)).toBe(J(comp.stripAllImages(h)));
    }
  }, 60_000);
});

describe("context window policy", () => {
  const events = () => {
    const seen: Array<[string, unknown[]]> = [];
    return { seen, handler: { onCompaction: (i: unknown) => seen.push(["onCompaction", [i]]), onRetry: (i: unknown) => seen.push(["onRetry", [i]]) } };
  };
  const http = (status: number, message: string) => ({ name: "ApiHttpError", status, message, body: message });
  const bunError = (e: any) => e.name === "ApiHttpError" ? new retry.ApiHttpError(e.message, e.status, null, e.body) : new Error(e.message);

  async function same(op: "compactIfNeeded" | "recoverFromFullContext" | "recoverFromImageFailure", input: any) {
    const h: Msg[] = clone(input.history);
    const calibration = clone(input.calibration ?? { charsPerToken: 4, calibrated: false });
    const state = { attempts: input.attempts ?? 0, imagesStripped: input.imagesStripped };
    const { seen, handler } = events();
    let result = false;
    let error: string | null = null;
    const ctx = { ...input, history: h, calibration, state, handler };
    try {
      if (op === "compactIfNeeded") result = win.compactIfNeeded(ctx);
      else {
        (op === "recoverFromFullContext" ? win.recoverFromFullContext : win.recoverFromImageFailure)(bunError(input.error), ctx);
        result = true;
      }
    } catch (e) { error = (e as Error).message; }
    const out = await rustWith(op, { op, ...input, calibration: input.calibration ?? { charsPerToken: 4, calibrated: false } });
    expect(out.done).toEqual({ result, error, history: J(h), charsPerToken: calibration.charsPerToken, calibrated: calibration.calibrated, attempts: state.attempts });
    expect(out.events).toEqual(JSON.parse(J(seen)));
    return result;
  }

  test("before sending, after a 400, after a refused image", async () => {
    let compacted = 0;
    for (const h of HISTORIES) {
      for (const [windowTokens, capTokens] of [[200_000, null], [20_000, null], [200_000, 3_000]] as const) {
        compacted += Number(await same("compactIfNeeded", { history: h, windowTokens, overheadChars: 5_000, capTokens }));
      }
      for (const error of [http(400, "API 400: prompt is too long: 250000 tokens > 200000 maximum"), http(400, "API 400: other"), { name: "Error", message: "boom" }]) {
        for (const attempts of [0, 2]) await same("recoverFromFullContext", { history: h, windowTokens: 30_000, overheadChars: 100, sentChars: 90_000, error, attempts, aborted: false });
      }
      for (const error of [http(413, "too large"), http(400, "API 400: Image was specified using image/png"), http(400, "API 400: images"), http(500, "image"), { name: "Error", message: "image" }]) {
        await same("recoverFromImageFailure", { history: h, error, aborted: false });
      }
      await same("recoverFromImageFailure", { history: h, error: http(413, "x"), aborted: false, imagesStripped: true });
    }
    expect(compacted).toBeGreaterThan(0);
  }, 60_000);

  test("messages, overhead and calibration", async () => {
    expect(await rust("contextFullMessage", 250000, 200000, 2)).toBe(win.contextFullMessage({ tokens: 250000, max: 200000 }, 2));
    const tools = [...CODING_TOOLS, { name: "mcp__a__b", description: "è", input_schema: {}, defer_loading: true }];
    for (const [t, system] of [[tools, "sys"], [[], undefined]] as const) {
      expect(await rust("overheadCharsFor", t, system ?? null, "id")).toBe(win.overheadCharsFor({ tools: () => [...t], system }, "id"));
    }
    for (const h of HISTORIES) {
      for (const usage of [{ input: 100, cacheRead: 5000, cacheWrite: 7 }, { input: 1, cacheRead: 0, cacheWrite: 0 }]) {
        const calibration = { charsPerToken: 4, calibrated: false };
        win.calibrateFrom(calibration, 9000, usage, h);
        expect(await rust("calibrateFrom", { charsPerToken: 4, calibrated: false }, 9000, usage, h)).toEqual(calibration);
      }
    }
  });
});

describe("history rehydration", () => {
  const call = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: "read_file", args: { path: "a" }, result: "ok", status: "success", ...extra });
  const THREADS: any[][] = [
    [],
    [{ role: "assistant", content: "system note" }],
    [{ role: "user", content: "q" }, { role: "assistant", content: "a" }, { role: "user", content: "next" }],
    [{ role: "user", content: "domanda" }, { role: "assistant", content: "cut", partial: 1 }, { role: "user", content: "altra" }],
    [{ role: "user", content: "q" }, { role: "assistant", content: "Ciao" }, { role: "assistant", content: "Ciao mondo" }, { role: "assistant", content: "note" }],
    [{ role: "user", content: "q" }, { role: "assistant", content: "  \n\t " }, { role: "user", content: "" }, { role: "user", content: "r" }],
    [
      { role: "user", content: "q" },
      {
        role: "assistant", content: "before 😀 middle after", toolCalls: [
          call("toolu_1", { contentOffset: 7 }), call("x:y😀", { contentOffset: 7, name: "\"product hunter\": Find best prices…" }),
          call("t3", { contentOffset: 3, result: undefined, detail: { output: "from detail" } }), call("t4", { result: undefined, error: "boom", status: "error" }),
          call("t5", { result: undefined }), call("t6", { contentOffset: 999, result: "a.png (10x10, image attached)\nnote" }),
          call("t7", { args: { command: "sshpass -p 'secret' ssh h" }, result: "Authorization: Bearer abc " + "z".repeat(60_000) }),
          call("t8", { name: "", args: undefined }), call("t9", { name: "a".repeat(200) }),
        ],
      },
      { role: "user", content: "steered words", id: "s1", steeredInto: "a1" },
      { role: "assistant", content: "answer", id: "a1" },
      { role: "user", content: "new" },
    ],
    [{ role: "user", content: "q", id: "u" }, { role: "assistant", content: "stump", partial: true, toolCalls: [call("t")] }, { role: "user", content: "lost", id: "v", steeredInto: "gone" }, { role: "user", content: "now" }],
    Array.from({ length: 30 }, (_, i) => i % 2 ? { role: "assistant", content: "ran", toolCalls: [call(`k${i}`, { args: { content: "c".repeat(5000) }, result: "r".repeat(30_000) })] } : { role: "user", content: `ask ${i}` }),
  ];

  test("the rebuilt history", async () => {
    for (const thread of THREADS) {
      for (const [rows, window] of [[1, rehydrate.REHYDRATE_WINDOW_TOKENS], [2, null], [1, 2_000]] as const) {
        expect(await rust("historyFromPersistedThread", thread, rows, window)).toBe(J(rehydrate.historyFromPersistedThread(clone(thread), rows, window)));
      }
    }
  });

  test("from the store, its failure included", async () => {
    const stored = [
      { id: "u1", role: "user", content: "q" },
      { id: "a1", role: "assistant", content: 5, partial: 0, toolCalls: null },
      { id: "s", role: "user", content: null, blocks: [{ kind: "steered", into: "a1" }] },
      { id: "s2", role: "user", content: "mid", blocks: [{ kind: "steered", into: "a1" }] },
      { id: "u2", role: "user", content: "now" },
    ];
    storeRows = stored;
    rehydrate.configureNativeHistorySource((k) => nativeHistorySource({ loadActiveThread: () => clone(stored) } as never, k));
    expect(await rust("rehydrateHistory", "k", true)).toBe(J(rehydrate.rehydrateHistory("k")));
    storeRows = new Error("db gone");
    rehydrate.configureNativeHistorySource(() => { throw new Error("db gone"); });
    expect(await rust("rehydrateHistory", "k", true)).toBe(J(rehydrate.rehydrateHistory("k")));
    rehydrate.configureNativeHistorySource(null);
    expect(await rust("rehydrateHistory", "k", false)).toBe(J(rehydrate.rehydrateHistory("k")));
  });

  test("names and ids the API accepts", async () => {
    for (const n of [undefined, "", "ok_name-1", "\"a b\": c…", "___", "é€", "x".repeat(129), "  lead  "]) {
      expect(await rust("apiToolName", n ?? null)).toBe(rehydrate.apiToolName(n));
    }
    for (const id of ["", "toolu_01", "a:b", "😀", "é.è"]) expect(await rust("apiToolId", id)).toBe(rehydrate.apiToolId(id));
  });
});

describe("retry decisions", () => {
  const errors = [
    ...[400, 401, 403, 404, 408, 409, 413, 422, 429, 500, 529].map((status) => ({ name: "ApiHttpError", status, message: `API ${status}`, body: "" })),
    { name: "ApiHttpError", status: 400, message: "API 400: x", body: "Your credit balance is too low", retryAfterMs: 5 },
    { name: "ApiHttpError", status: 400, message: "purchase more credits", body: "" },
    ...["overloaded_error", "api_error", "rate_limit_error", "timeout_error", "authentication_error", "invalid_request_error"].flatMap((errorType) =>
      [false, true].map((emitted) => ({ name: "ApiStreamError", errorType, emitted, message: `stream ${errorType}` }))),
    { name: "ApiTransportError", emitted: false, message: "net" }, { name: "ApiTransportError", emitted: true, message: "net" },
    { name: "ApiHeadersTimeoutError", message: "slow" }, { name: "Error", message: "plain" },
  ];
  const bunError = (e: any): Error =>
    e.name === "ApiHttpError" ? new retry.ApiHttpError(e.message, e.status, e.retryAfterMs ?? null, e.body)
    : e.name === "ApiStreamError" ? new retry.ApiStreamError(e.message, e.errorType, e.emitted)
    : e.name === "ApiTransportError" ? new retry.ApiTransportError(e.message, e.emitted)
    : e.name === "ApiHeadersTimeoutError" ? new retry.ApiHeadersTimeoutError(e.message)
    : new Error(e.message);

  test("verdicts", async () => {
    for (const e of errors) expect(await rust("classifyFailure", e)).toEqual(retry.classifyFailure(bunError(e)) as never);
  });

  test("retry-after, backoff, the last message", async () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    for (const h of [null, "", "0", "3", " 2.5 ", "0.0005", "9999", "Thu, 01 Jan 2026 00:00:07 GMT", "Wed, 31 Dec 2025 00:00:00 GMT", "Thursday, 01-Jan-26 00:00:09 GMT", "2026-01-01T00:00:12Z", "2026-01-01T00:00:12.5Z", "2026-01-01T01:00:12+01:00", "2026-01-01T00:00:12", "2026-01-02", "2026-01-01+02:00", "soon"]) {
      expect(await rust("parseRetryAfter", h, now)).toBe(retry.parseRetryAfter(h, now));
    }
    const policy = { maxAttempts: 28, baseMs: 500, capMs: 30_000 };
    for (const attempt of [1, 2, 7, 28, 2000]) {
      for (const after of [null, 100, 45_000]) expect(await rust("backoffMs", attempt, policy, after)).toBe(retry.backoffMs(attempt, { ...policy, jitter: () => 1 }, after));
    }
    for (const [n, ms] of [[1, 0], [2, 499], [3, 1500], [10, 122_400]] as const) expect(await rust("exhaustedMessage", "m", n, ms)).toBe(retry.exhaustedMessage("m", n, ms));
  });

  test("the round loop", async () => {
    const http = (status: number, extra: object = {}) => ({ name: "ApiHttpError", status, message: `API ${status}`, body: "", ...extra });
    const ok = { ok: "done" };
    const transport = { name: "ApiTransportError", emitted: false, message: "net" };
    const slow = { name: "ApiHeadersTimeoutError", message: "slow" };
    const credit = http(400, { body: "credit balance is too low" });
    const far = Date.parse("2099-01-01T00:00:00Z");
    const cases: any[] = [
      { script: [ok] },
      { script: [http(529), transport, ok] },
      { script: [http(400)] },
      { script: [http(529), http(400)] },
      { script: [http(529), http(529), http(529), http(529)], policy: { maxAttempts: 3 } },
      { script: [transport, transport], policy: { maxAttempts: 2 } },
      { script: [http(401), ok], renew: "t1" },
      { script: [http(401), http(401)], renew: "t1" },
      { script: [http(401)] },
      { script: [slow, http(503), slow, slow, ok], policy: { maxAttempts: 9 } },
      { script: [credit, ok], switchTo: "t2" },
      { script: [credit, ok] },
      { script: [credit], switchThrows: "all accounts spent" },
      { script: [http(429), ok], switchTo: "t2", saturatedUntil: far },
      { script: [http(429), ok], switchTo: "t2" },
      { script: [http(429), ok], saturatedUntil: far },
      { script: [http(429, { retryAfterMs: 3 }), ok], saturatedUntil: 1 },
    ];
    for (const c of cases) {
      const policy = { maxAttempts: 4, baseMs: 1, capMs: 4, ...c.policy };
      const notices: unknown[] = [];
      const tokens: string[] = [];
      const auth = { token: "t0" };
      let n = 0;
      const result: any = {};
      try {
        result.ok = await retry.retryRound(async (token) => {
          tokens.push(token);
          const step = c.script[n++] ?? { name: "Error", message: "" };
          if (step.ok) return step.ok;
          throw bunError(step);
        }, {
          auth, policy: { ...policy, jitter: () => 1 }, renewToken: async () => c.renew ?? null, onRetry: (i) => notices.push(i),
          onSaturated: async () => c.saturatedUntil ?? null,
          onAccountExhausted: async () => { if (c.switchThrows) throw new Error(c.switchThrows); return c.switchTo ?? null; },
        });
      } catch (e: any) {
        result.error = { name: e.name, message: e.message, ...(e.status !== undefined ? { status: e.status, retryAfterMs: e.retryAfterMs, body: e.body } : {}), ...(e.errorType ? { errorType: e.errorType } : {}), ...(e.emitted !== undefined ? { emitted: e.emitted } : {}) };
      }
      const got = await rust("retryRound", { ...c, policy });
      // The time left until a far reset is read from each side's own clock.
      if (got.error?.retryAfterMs > 1e9) got.error.retryAfterMs = result.error.retryAfterMs;
      expect(got).toEqual({ ...result, tokens, notices, last: auth.token });
    }
  });
});

describe("blocks, ends and results", () => {
  test("forApi, roundEnd, usage, the log line", async () => {
    const blocks = [
      { type: "text" }, { type: "text", text: "t", input: {} }, { type: "tool_use", id: "i", name: "n", text: "" },
      { type: "thinking", thinking: "th", signature: "" }, { type: "thinking", signature: "s", text: "" }, { type: "redacted_thinking", data: "d" },
    ] as loop.Block[];
    expect(await rust("forApi", blocks)).toBe(J(loop.forApi(blocks)));
    for (const reason of [null, "end_turn", "tool_use", "max_tokens", "refusal", "pause_turn"]) {
      for (const [uses, count] of [[0, 0], [0, 2], [1, 1]] as const) {
        for (const details of [null, {}, { explanation: "  why " }, { explanation: " ", category: "cyber" }]) {
          expect(await rust("roundEnd", reason, uses, count, details)).toEqual(JSON.parse(J(loop.roundEnd(reason, uses, count, details))));
        }
      }
    }
    const usage = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cacheWrite1h: 5 };
    expect(await rust("toProviderUsage", usage)).toEqual(loop.toProviderUsage(usage));
    for (const sessionId of [undefined, "s"]) {
      const args = { at: "now", sessionId, round: 2, usage, compacted: !!sessionId };
      expect(await rust("formatNativeRoundLog", args)).toBe(loop.formatNativeRoundLog(args));
    }
  });

  test("tool results, clipped and with images", async () => {
    const cases: any[] = [
      { content: "ok" }, { content: "y".repeat(60_000) }, { content: "x", references: ["mcp__a__b", "c"] }, { content: "x", references: [], images: [] },
      { content: "a.png (200x100, image attached)", images: [{ mediaType: "image/png", data: PNG, label: "a.png" }] },
      { content: "c", images: [{ mediaType: "image/png", data: Buffer.from("nope").toString("base64"), label: "b.png" }] },
      { content: "c", images: [{ mediaType: "x", data: Buffer.from("<svg width='2' height='2'></svg>").toString("base64"), label: "v.svg" }, { mediaType: "image/png", data: PNG, label: "a" }] },
    ];
    for (const c of cases) expect(await rust("toolResultContent", c)).toBe(J(await loop.toolResultContent(c)));
  });
});

// ── Requests and whole turns ────────────────────────────────────────────────

const sse = (events: unknown[]) => events.map((e: any) => `event: ${e.type}\r\ndata: ${J(e)}\r\n\r\n`).join("");
const start = (usage: object = { input_tokens: 10 }) => ({ type: "message_start", message: { usage } });
const open = (index: number, content_block: object) => ({ type: "content_block_start", index, content_block });
const delta = (index: number, d: object) => ({ type: "content_block_delta", index, delta: d });
const close = (index: number) => ({ type: "content_block_stop", index });
const end = (stop_reason: string | null, output_tokens = 5, extra: object = {}) => ({ type: "message_delta", delta: { stop_reason, ...extra }, usage: { output_tokens } });
const say = (index: number, text: string) => [open(index, { type: "text", text: "" }), delta(index, { type: "text_delta", text }), close(index)];
const tool = (index: number, id: string, name: string, input: string) => [open(index, { type: "tool_use", id, name, input: {} }), delta(index, { type: "input_json_delta", partial_json: input }), close(index)];
const answer = (text: string, reason = "end_turn"): Reply => ({ body: sse([start(), ...say(0, text), end(reason)]) });

const TOOLS_MCP = [...CODING_TOOLS, { name: "mcp__s__one", description: "one", input_schema: { type: "object" } }, { name: "mcp__s__two", description: "two", input_schema: { type: "object" } }];

test("request bodies and the history they leave", async () => {
  const combos: any[] = [];
  for (const model of ["claude-opus-5-5", "claude-sonnet-4-5[1m]", "claude-haiku-4-5", "claude-opus-4-6", "claude-3-5-haiku", "local-llama"]) {
    for (const effort of [null, "low", "high", "XHIGH ", "max", "nonsense"]) combos.push({ model, effort });
  }
  combos.push({ model: "claude-opus-5-5", maxTokens: 900_000, system: "Sys è", cacheMode: "oneShot" }, { model: "claude-haiku-4-5", effort: "max", maxTokens: 10, system: "" });
  const histories: Msg[][] = [[{ role: "user", content: "hi \u2028 😀" }], [{ role: "user", content: "" }], [], HISTORIES[2]!, [{ role: "assistant", content: [{ type: "tool_use", id: "a", name: "n", input: { "10": 1.5, "2": 1e21, z: -0 } }] }]];
  for (const [i, c] of combos.entries()) {
    const h = clone(histories[i % histories.length]!);
    const tools = i % 7 === 0 ? [] : TOOLS_MCP;
    const mine = (await rustWith("buildRoundRequest", { ...c, history: h, tools })).done;
    const bun = loop.buildRoundRequest({ ...c, history: h, tools: () => clone(tools) });
    expect(mine).toEqual({ body: J(bun.body), longWindow: bun.longWindow, history: unmarked(h) });
  }
});

test("keep-alive and probe send the same request", async () => {
  const h: Msg[] = [{ role: "user", content: "q" }, { role: "assistant", content: [{ type: "text", text: "a" }] }];
  const reply = { body: sse([start({ input_tokens: 1, cache_read_input_tokens: 2, cache_creation_input_tokens: 3 })]) };
  const failed = { status: 429, body: "no".repeat(400) };
  const spec = { model: "claude-sonnet-4-5[1m]", effort: "high", system: "s" };
  for (const r of [reply, failed, { body: "data: {}\n" }]) {
    script = [r, r];
    requests = [];
    let bun: unknown;
    try { bun = await loop.pingPromptCache({ ...spec, history: h, tools: () => TOOLS_MCP }, "tok", ws); }
    catch (e: any) { bun = { error: e.message }; }
    const got = (await rustWith("pingPromptCache", { ...spec, history: h, tools: TOOLS_MCP, workspace: ws })).done;
    expect(got).toEqual(bun);
    expect(requests[1]).toEqual(requests[0]!);
  }
  for (const status of [200, 400]) {
    script = [{ status, body: "" }, { status, body: "" }];
    requests = [];
    expect(await rust("probeModel", "claude-sonnet-5-5")).toBe(await loop.probeModel("claude-sonnet-5-5"));
    expect(requests[0]).toEqual(requests[1]!);
  }
});

interface Turn {
  replies: Reply[];
  history?: Msg[];
  opts?: Record<string, any>;
  abortOn?: string;
  setup?: () => void;
}

/** Both loops over the same script; what each sent, told and left behind. */
async function turn(c: Turn) {
  // Unmarked copies of the tools on both sides: Bun's `applyPromptCache` leaves its mark on the shared
  // `CODING_TOOLS` objects, and its context estimate then counts those 48 characters.
  const base = {
    model: "claude-haiku-4-5", sessionId: "s1", autonomy: "auto-apply", ...c.opts,
    tools: JSON.parse(unmarked(c.opts?.tools ?? CODING_TOOLS)),
  };
  const history = c.history ?? [{ role: "user", content: "read notes.txt" }];
  const policy = { maxAttempts: 4, baseMs: 1, capMs: 4 };

  // Bun
  scripted = {};
  observed = createDelegationTracker({ everyInlineCalls: 2, minContextTokens: 0 });
  c.setup?.();
  script = clone(c.replies);
  requests = [];
  const events: Array<[string, unknown[]]> = [];
  const names = ["onTextDelta", "onThinkingDelta", "onThinkingStart", "onThinkingEnd", "onToolStart", "onToolExecStart", "onToolUpdate", "onToolArgsUpdate", "onToolActivity",
    "onRetry", "onToolResult", "onCompaction", "onUserInputRequired", "onDone", "onError", "onAborted"];
  const abort = new AbortController();
  const handler = Object.fromEntries(names.map((n) => [n, (...args: unknown[]) => {
    events.push([n, JSON.parse(J(args))]);
    if (c.abortOn === n) abort.abort("user");
  }])) as never;
  const steer = clone(base.steer ?? []);
  const bunHistory: Msg[] = clone(history);
  const calibration = { charsPerToken: 4, calibrated: false };
  let count = 0;
  const roundUsage: unknown[] = [];
  const hooks = base.hooks ? { declares: () => true, run: async (e: string, p: any) => scripted.hook?.(e, p) ?? { ok: true } } : undefined;
  let bun: any;
  try {
    const out = await loop.runAgentTurn({
      model: base.model, effort: base.effort, maxTokens: base.maxTokens, system: base.system, autonomy: base.autonomy as never,
      sessionId: base.sessionId, reminder: base.reminder, compactAtTokens: base.compactAtTokens,
      tools: () => clone(base.tools),
      allowTool: base.denyTools ? (n) => !base.denyTools.includes(n) : undefined,
      topics: base.topics, hooks: hooks as never, history: bunHistory, toolContext: { workspace: ws }, calibration,
      retryPolicy: { ...policy, jitter: () => 1 }, headersTimeoutMs: base.headersTimeoutMs, signal: abort.signal,
      delegation: { observe: (n: readonly string[], t: number) => (scripted.nudge ? observed.observe(n, t) : null) } as never,
      onRequestStart: () => count++, onRoundUsage: (u) => roundUsage.push(u),
      takeSteer: () => { const next = steer.shift() ?? []; if (next.throws) throw new Error(next.throws); return next; },
    }, handler);
    bun = { turnEnd: JSON.parse(J(out.turnEnd)), text: out.text, usage: out.usage };
  } catch (e: any) {
    bun = { error: { name: e.name, message: e.message } };
  }
  bun = { ...bun, history: unmarked(bunHistory), charsPerToken: calibration.charsPerToken, requests: count, roundUsage };
  const bunSent = requests;

  // Rust
  scripted = {};
  observed = createDelegationTracker({ everyInlineCalls: 2, minContextTokens: 0 });
  c.setup?.();
  script = clone(c.replies);
  requests = [];
  const mine = await rustWith("turn", { ...base, history, workspace: ws, retryPolicy: policy, abortOn: c.abortOn });
  if (mine.done.error) mine.done.error = { name: mine.done.error.name, message: mine.done.error.message };

  expect(requests.map((r) => r.body)).toEqual(bunSent.map((r) => r.body));
  expect(requests.map((r) => r.headers)).toEqual(bunSent.map((r) => r.headers));
  expect(mine.events).toEqual(events);
  expect(mine.done).toEqual(bun);
  return { events, bun, sent: bunSent };
}

describe("whole turns against the same fake model", () => {
  test("four rounds: thinking, several tools, a denial, images, nudge, steer, reminder", async () => {
    const { bun, events, sent } = await turn({
      replies: [
        { body: sse([
          start({ input_tokens: 100, cache_read_input_tokens: 5, cache_creation_input_tokens: 7, cache_creation: { ephemeral_1h_input_tokens: 7 } }),
          open(0, { type: "thinking", thinking: "", signature: "" }), delta(0, { type: "thinking_delta", thinking: "" }), delta(0, { type: "thinking_delta", thinking: "let me " }),
          delta(0, { type: "signature_delta", signature: "sig" }), close(0),
          open(1, { type: "redacted_thinking", data: "enc" }), close(1),
          ...say(2, "Reading."),
          ...tool(3, "t1", "read_file", J({ path: "notes.txt" })),
          ...tool(4, "t2", "bash", J({ command: "rm -rf /" })),
          { type: "ping" }, end("tool_use", 20),
        ]) + "data: [DONE]\ndata: not json\n" },
        { body: sse([start(), ...tool(0, "t3", "todo_write", J({ todos: [] })), ...tool(1, "t4", "nope_tool", "{}"), ...tool(2, "t5", "grep", J({ pattern: "due", path: "." })), end("tool_use")]) },
        { body: sse([start(), ...tool(0, "t6", "bash", J({ command: "printf hi", cwd: "." })), ...tool(1, "t7", "tool_search", J({ query: "select:mcp__s__one" })), ...tool(2, "t8", "ask_user_question", J({ questions: [{ question: "q", options: [{ label: "a" }, { label: "b" }] }] })), end("tool_use")]) },
        { body: sse([start(), open(0, { type: "text", text: "Done: " }), delta(0, { type: "text_delta", text: "all 😀" }), end("end_turn")]) },
      ],
      opts: { tools: TOOLS_MCP, system: "Be short.", effort: "high", reminder: "Answer in English.", steer: [["stop after this"], { throws: "queue gone" }] },
      setup: () => { scripted.nudge = true; },
    });
    expect(bun.turnEnd).toEqual({ end: "end_turn" });
    expect(sent.length).toBe(4);
    expect(events.map((e) => e[0])).toContain("onUserInputRequired");
    expect(bun.history).toContain("Topics: ");
  });

  test("hooks, a sub-agent's denial, an MCP call", async () => {
    await turn({
      replies: [{ body: sse([start(), ...tool(0, "a", "read_file", J({ path: "notes.txt" })), ...tool(1, "b", "bash", J({ command: "echo 1" })), ...tool(2, "c", "mcp__s__gone", "{}"), ...tool(3, "d", "write_file", J({ path: "w", content: "x" })), end("tool_use")]) }, answer("ok")],
      opts: { hooks: true, denyTools: ["write_file"] },
      setup: () => {
        scripted.hook = (event, p) => event === "session-start" ? { ok: true, additionalContext: "from the hook" }
          : event === "pre-tool" && p.tool_name === "bash" ? { ok: false, reason: "not now" }
          : event === "pre-tool" ? { ok: true, updatedInput: p.tool_input }
          : { ok: true, additionalContext: "noted" };
      },
    });
  });

  test("retries: overload in a 200, then a 529", async () => {
    await turn({ replies: [{ body: sse([{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }]) }, { status: 529, body: "busy", headers: { "retry-after": "0" } }, answer("hi")] });
  });

  test("give-ups: a 400, an error after text, attempts spent", async () => {
    await turn({ replies: [{ status: 400, body: J({ error: { message: "bad" } }) }] });
    await turn({ replies: [{ body: sse([start(), ...say(0, "partial"), { type: "error", error: { type: "overloaded_error" } }]) }] });
    await turn({ replies: [...Array(3).fill({ status: 503, body: "down" }), { status: 500, body: "x" }] });
  });

  test("a 401 renews nothing: the message says how", async () => {
    await turn({ replies: [{ status: 401, body: "revoked" }] });
  });

  test("no response headers: retried on a new socket, given up after three", async () => {
    const stuck = { delayMs: 400, body: "" };
    await turn({ replies: [stuck, answer("here")], opts: { headersTimeoutMs: 60 } });
    await turn({ replies: [stuck, stuck, stuck, answer("never")], opts: { headersTimeoutMs: 60 } });
  });

  test("a Stop during the wait for a retry", async () => {
    const { bun } = await turn({ replies: [{ status: 529, body: "busy" }, answer("never")], abortOn: "onRetry" });
    expect(bun.error).toEqual({ name: "AbortError", message: "user" });
  });

  test("the output cap: in prose, then inside a call", async () => {
    await turn({ replies: [answer("first half ", "max_tokens"), answer("second half")] });
    await turn({
      replies: [{ body: sse([start(), ...say(0, "Writing."), open(1, { type: "tool_use", id: "w", name: "write_file", input: {} }), delta(1, { type: "input_json_delta", partial_json: "{\"path\":\"a\",\"content\":\"xx" }), close(1), end("max_tokens")]) }, answer("fine")],
      opts: { maxTokens: 2000 },
    });
    await turn({ replies: Array(5).fill(answer("more ", "max_tokens")) });
  });

  test("ends: refusal, a cut call, nothing at all", async () => {
    await turn({ replies: [{ body: sse([start(), end("refusal", 0, { stop_details: { type: "refusal", category: "cyber", explanation: "No." } })]) }] });
    await turn({ replies: [{ body: sse([start(), ...tool(0, "t", "read_file", "{}")]) }] });
    await turn({ replies: [{ body: sse([start()]) }] });
  });

  test("a full context and a refused image are recovered", async () => {
    await turn({ history: history(21, 10), replies: [{ status: 400, body: "prompt is too long: 250000 tokens > 200000 maximum" }, answer("after")] });
    await turn({ history: history(22, 40), replies: [{ status: 413, body: "too large" }, answer("after")] });
    await turn({ history: history(23, 3), replies: [{ status: 400, body: "prompt is too long: 9 tokens > 5 maximum" }, { status: 400, body: "prompt is too long: 9 tokens > 5 maximum" }, { status: 400, body: "prompt is too long: 9 tokens > 5 maximum" }] });
  }, 60_000);

  test("compaction at the start of a turn", async () => {
    const { events } = await turn({ history: [...history(31, 20), { role: "user", content: "now" }], replies: [answer("ok")], opts: { compactAtTokens: 2000 } });
    expect(events.map((e) => e[0])).toContain("onCompaction");
  }, 60_000);

  test("a Stop while a tool runs keeps what ran", async () => {
    for (const abortOn of ["onToolResult", "onTextDelta"]) {
      await turn({ replies: [{ body: sse([start(), ...say(0, "Going."), ...tool(0 + 1, "a", "read_file", J({ path: "notes.txt" })), ...tool(2, "b", "read_file", J({ path: "notes.txt" })), end("tool_use")]) }, answer("never")], abortOn });
    }
  });

  test("no credential, spent accounts, a failed renewal", async () => {
    const real = await getAccessToken();
    expect(real).toBe("tok-A");
    scripted.token = null;
    const mine = await rustWith("turn", { model: "claude-haiku-4-5", history: [], workspace: ws });
    expect(mine.events).toEqual([["onError", ["nessuna credenziale Claude: fai `claude` → /login una volta, poi riprova"]]]);
    scripted.token = { throws: "boom" };
    const failed = await rustWith("turn", { model: "claude-haiku-4-5", history: [], workspace: ws });
    expect(failed.done.turnEnd.detail).toBe("sessione Claude scaduta: boom. Fai `claude` → /login, poi riprova");
    scripted.token = { throws: "all spent", exhausted: true };
    const spent = await rustWith("turn", { model: "claude-haiku-4-5", history: [], workspace: ws });
    expect(spent.done.turnEnd).toEqual({ end: "error", cause: "rate-limit", detail: "all spent" });
  });
});
