/**
 * The Rust engine (turn loop, compaction, history) against what the Bun engine
 * did on the same inputs, errors included, and whole multi-round turns against a
 * local fake model. Bun's answers are recorded in `parity-engine.cases.json`,
 * taken from the Bun server before it was removed: the answer of each function,
 * and of each thing the engine asks its host (the driver asks this file).
 * Long answers are held as length and SHA-256. Only the fake model listens, on
 * 127.0.0.1.
 *
 *   cargo build --manifest-path native/server-native-agent/Cargo.toml --bin driver_engine
 *   bun test ./native/server-native-agent/parity-engine.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { brotliDecompressSync, crc32, deflateSync } from "node:zlib";

import { recordedCases } from "../recorded";

import { startDriver, type Outside } from "./driver-engine";

type Msg = { role: string; content: any };
type Block = Record<string, unknown>;
type Tool = { name: string; description?: string; input_schema: object; defer_loading?: boolean };
const J = JSON.stringify;
/** Bun leaves the cache mark of the last request in the history; the next build strips it, so Rust never stores it. */
const unmarked = (h: unknown) => J(h, (k, v) => (k === "cache_control" ? undefined : v));
const clone = <T>(v: T): T => structuredClone(v);

// ── Bun's answers, recorded ─────────────────────────────────────────────────

const recorded = recordedCases(import.meta.path);
/** The names a recorded value holds for what is born at run time, filled in `beforeAll`. */
let places: Array<[string, string]> = [];
const mask = (t: string) => places.reduce((out, [name, value]) => out.replaceAll(value, name), t);
const unmask = (t: string) => places.reduce((out, [name, value]) => out.replaceAll(name, value), t);
const sha = (t: string) => createHash("sha256").update(t).digest("hex");
/** One spelling per value: keys sorted, `undefined` as JSON has it. */
const canon = (v: unknown): string => mask(JSON.stringify(v ?? null, (_k, x) =>
  x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
/** What an answer is compared as: itself, or past 1500 characters its length and SHA-256. */
const small = (v: unknown): any => { const t = canon(v); return t.length < 1500 ? JSON.parse(t) : { sha256: sha(t), length: t.length }; };
const fields = (o: object) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, small(v)]));
/** The test running now: the keys of what it asks for start with it. */
let label = "";
const it = (name: string, run: () => unknown, timeout?: number) => test(name, async () => { label = name; await run(); }, timeout);
/** What Bun answered, in the order the running test asks. */
const bunSaid = <T = any>(op: string): T => recorded.take<T>(`${label} | ${op}`);
/** `got` is what Bun answered. */
const asBun = (op: string, got: unknown) => expect(small(got)).toEqual(bunSaid(op));

/** A port's answer is handed back to Rust, so it is stored whole: large ones brotli'd (`br`). */
const unpack = (p: any) => JSON.parse(unmask(p.br ? brotliDecompressSync(Buffer.from(p.br, "base64")).toString() : JSON.stringify(p.v)));
/** Ports whose answer depends on their arguments alone: one case per call, whoever makes it. */
const PURE = new Set(["thinkingConfig", "modelMaxOutputTokens", "applyPromptCache", "contextWindowFor", "imageSize", "redactSecrets", "redactDeep", "toolCallResultText",
  "isCreditExhausted", "detectUserInputRequest", "extractPartialToolArgs", "partialArgsEmitMs", "userAgent", "messagesUrl", "workingDirectoryHeader",
  "isDeferrableTool", "withDeferredMcp", "runToolSearch", "isTopicsTool", "isMcpTool", "pathFromImageCaption", "normalizeImage", "decide"]);
const answers = new Map<string, unknown>();
/** What Bun's function answered a port the engine asks: the same question, or no case. */
const port = (name: string) => async (...args: unknown[]) => {
  const key = `${PURE.has(name) ? "port" : label} | ${name} ${sha(canon(args)).slice(0, 16)}`;
  if (answers.has(key)) return unpack(answers.get(key));
  const stored = recorded.take(key);
  if (PURE.has(name)) answers.set(key, stored);
  return unpack(stored);
};

// ── The outside world ──────────────────────────────

let scripted: { hook?: (event: string, payload: any) => any; nudge?: boolean; token?: any } = {};
let storeRows: any[] | Error = [];

const token = port("getAccessToken");
const nudge = port("observe");

const outside: Outside = {
  thinkingConfig: port("thinkingConfig"),
  modelMaxOutputTokens: port("modelMaxOutputTokens"),
  contextWindowFor: port("contextWindowFor"),
  imageSize: port("imageSize"),
  redactSecrets: port("redactSecrets"),
  redactDeep: port("redactDeep"),
  toolCallResultText: port("toolCallResultText"),
  isCreditExhausted: port("isCreditExhausted"),
  detectUserInputRequest: port("detectUserInputRequest"),
  extractPartialToolArgs: port("extractPartialToolArgs"),
  partialArgsEmitMs: port("partialArgsEmitMs"),
  providerHeld: port("providerHeld"),
  liftApiDownHold: port("liftApiDownHold"),
  recoverAfter401: port("recoverAfter401"),
  switchAccount: port("switchAccount"),
  userAgent: port("userAgent"),
  messagesUrl: port("messagesUrl"),
  workingDirectoryHeader: port("workingDirectoryHeader"),
  withDeferredMcp: port("withDeferredMcp"),
  isDeferrableTool: port("isDeferrableTool"),
  runToolSearch: port("runToolSearch"),
  executeTool: port("executeTool"),
  isTopicsTool: port("isTopicsTool"),
  executeTopicsTool: port("executeTopicsTool"),
  normalizeImage: port("normalizeImage"),
  pathFromImageCaption: port("pathFromImageCaption"),
  isMcpTool: port("isMcpTool"),
  executeMcpTool: port("executeMcpTool"),
  decide: port("decide"),
  applyPromptCache: port("applyPromptCache"),
  getAccessToken: () => (scripted.token !== undefined ? scripted.token : token()),
  observe: (names, tokens) => (scripted.nudge ? nudge(names, tokens) : null),
  engineHoldUntil: () => 0,
  engineJustGaveUp: () => false,
  saturationHold: () => null,
  releaseHoldIfFreed: () => null,
  codingTools: () => CODING,
  hook: (event, payload) => scripted.hook?.(event, payload) ?? { ok: true },
  loadActiveThread: () => storeRows instanceof Error ? { throws: storeRows.message } : storeRows,
};

/** Bun's tool declarations and constants, as they were before any request marked them. */
const CODING: Tool[] = recorded.take("CODING_TOOLS");
const BUDGET: number = recorded.take("PERSON_WORDS_BUDGET");
const RESUME_PROMPT: string = recorded.take("MAX_TOKENS_RESUME_PROMPT");
const REHYDRATE_TOKENS: number = recorded.take("REHYDRATE_WINDOW_TOKENS");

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
    const uses: Block[] = Array.from({ length: 1 + Math.floor(r() * 2) }, (_, k) => ({
      type: "tool_use", id: `t${i}_${k}`, name: r() < 0.5 ? "write_file" : "read_file",
      input: { path: `f${i}`, content: text(r, r() < 0.3 ? 3000 : 100), list: r() < 0.3 ? [text(r, 400), 2] : [1], n: i, "7": "seven", done: true, nothing: null },
    }));
    out.push({ role: "assistant", content: r() < 0.5 ? uses : [{ type: "thinking", thinking: text(r, 100), signature: "sig" }, { type: "text", text: text(r, 300) }, ...uses] });
    out.push({
      role: "user",
      content: uses.map((u): Block => {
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
  places = [["{{root}}", root], ["{{root%}}", encodeURIComponent(root)], ["{{api}}", `127.0.0.1:${fake.port}`]];
  ws = join(root, "ws");
  mkdirSync(join(root, "home"));
  mkdirSync(ws);
  writeFileSync(join(ws, "notes.txt"), "line one\nline due 😀\n");
  process.env.HOME = join(root, "home");
  process.env.TOPICS_CREDENTIALS_KEYCHAIN = "0";
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${fake.port}`;
  driver = startDriver(outside);
});
afterAll(() => {
  driver?.stop();
  fake.stop(true);
  for (const k of ENV_KEYS) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => { scripted = {}; script = []; requests = []; answers.clear(); });

// ── Pure functions ──────────────────────────────────────────────────────────

describe("long window, user words, repair", () => {
  it("long window", async () => {
    for (const id of ["claude-opus-5", "claude-opus-5[1m]", "x[1m]y", "[1m]"]) asBun("splitLongWindow", await rust("splitLongWindow", id));
    for (const b of [true, false]) asBun("betaHeader", await rust("betaHeader", b));
    for (const [s, d] of [[400, "The LONG CONTEXT beta is not yet available " + "z".repeat(300)], [400, "nope"], [500, "long context beta"], [529, "😀".repeat(200)]] as const) {
      asBun("spiegaErrore", await rust("spiegaErrore", s, d, "claude-haiku-4-5[1m]"));
    }
  });

  it("notices and the person's words", async () => {
    // Past the budget, past one message's own ceiling, with and without a date.
    const many = Array.from({ length: 40 }, (_, k) => ({ ...(k % 2 ? { at: "2026-12-25T18:03:09.000Z" } : {}), text: `${k} ${"è😀".repeat(k === 39 ? 3_000 : 300)}` }));
    for (const [n, w] of [[1, []], [12, [{ text: "a" }, { at: "2026-12-25T18:03:09.000Z", text: "b\nc" }]], [3, many]] as const) {
      for (const budget of [BUDGET, 2_000, 0]) asBun("droppedNotice", await rust("droppedNotice", n, w, budget));
    }
    const msgs: Msg[] = [
      { role: "user", content: "  first  " }, { role: "assistant", content: "no" }, { role: "user", content: "x".repeat(299) + "😀😀" },
      { role: "user", content: [{ type: "tool_result", content: "r" }] }, { role: "user", content: [{ type: "text", text: " a " }, { type: "text", text: "b " }] },
      { role: "user", content: "\ufeff \n" }, { role: "user", content: "<system-reminder>x" }, { role: "user", content: RESUME_PROMPT },
    ];
    for (const m of [msgs, msgs.slice(0, 2), [], ...HISTORIES]) asBun("wordsInHistory", await rust("wordsInHistory", m));
    const said = [{ text: "first" }, { text: "a" }, { text: "a" }, { text: "gone", at: "2026-01-01T00:00:00Z" }];
    asBun("wordsNotIn", await rust("wordsNotIn", said, msgs));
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
    asBun("personWordsOfThread", await rust("personWordsOfThread", envelopes));
    const marked = relayed.map((content) => ({ role: "user", content, blocks: [{ kind: "dispatched-envelope", byPerson: true }] }));
    asBun("personWordsOfThread", await rust("personWordsOfThread", marked));
    const texts = relayed.map((text) => ({ text }));
    for (const budget of [BUDGET, 500, 0]) asBun("droppedNotice", await rust("droppedNotice", 1, texts, budget));
    const rows = [
      { role: "user", content: " typed ", timestamp: "2026-12-25T18:03:09.000Z" }, { role: "assistant", content: "no" },
      { role: "user", content: "report", blocks: [{ kind: "subagent-result", results: [] }] },
      { role: "user", content: "from a chat", blocks: [{ kind: "agent-message", route: {} }] },
      { role: "user", content: "steered", blocks: [{ kind: "steered" }] }, { role: "user", content: "by an agent", blocks: [{ kind: "steered", byAgent: true }] },
      { role: "user", content: "resume", blocks: [{ kind: "tool-budget-resume" }] }, { role: "user", content: "LAST TURN on `x`" },
      { role: "user", content: "  " },
    ];
    asBun("personWordsOfThread", await rust("personWordsOfThread", rows));
    expect((await rust("personWordsOfThread", rows)).map((w: { text: string }) => w.text)).toEqual(["typed", "steered"]);
  });

  it("dangling tool calls", async () => {
    const cases: Msg[][] = [
      [],
      [{ role: "user", content: "q" }, { role: "assistant", content: [{ type: "tool_use", id: "a", name: "n", input: {} }] }],
      [{ role: "assistant", content: [{ type: "text", text: "t" }, { type: "tool_use", id: "a", name: "n", input: {} }] }, { role: "user", content: "x" }, { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "r" }] }],
      [{ role: "assistant", content: [{ type: "tool_use", id: "a", name: "n", input: {} }, { type: "tool_use", id: "b", name: "n", input: {} }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: "r" }] }],
      ...HISTORIES,
    ];
    for (const h of cases) {
      asBun("orphanToolUseIds", await rust("orphanToolUseIds", h));
      asBun("pruneDanglingToolUses", await rust("pruneDanglingToolUses", h));
    }
  });
});

describe("compaction", () => {
  it("thresholds, ratios, the refusal's numbers, clipping", async () => {
    for (const [w, calibrated, capTokens] of [[200000, true, null], [200000, false, 100000], [1_000_000, true, 120000], [200000, true, 0], [200000, true, 999999], [0, false, 5]] as const) {
      asBun("compactionThresholds", await rust("compactionThresholds", w, calibrated, capTokens));
    }
    for (const [c, t] of [[100, 30], [100, 1000], [100, 1], [0, 5], [5, 0]] as const) asBun("charsPerTokenFrom", await rust("charsPerTokenFrom", c, t));
    for (const m of ["prompt is too long: 1000176 tokens > 1000000 maximum", "API 400: Prompt Is Too Long:5 token>3 maximum", "overloaded", "prompt is too long"]) {
      asBun("promptTooLong", await rust("promptTooLong", m));
    }
    for (const t of ["", "abc", "a".repeat(30), "ab😀".repeat(10), "😀".repeat(20)]) {
      for (const [h, l] of [[0, 0], [3, 3], [7, 2], [2, 7], [100, 1]] as const) asBun("clipToolResult", await rust("clipToolResult", t, h, l));
    }
  });

  it("estimates and windows", async () => {
    for (const h of HISTORIES) {
      asBun("estimateChars", await rust("estimateChars", h, 17));
      for (const ratio of [4, 1.7, 0]) asBun("estimateTokens", await rust("estimateTokens", h, 100, ratio));
    }
    for (const m of ["claude-opus-5", "claude-opus-5[1m]", "claude-sonnet-4-1m", "claude-sonnet-5-5", "unknown-model", "opus", "gpt-4o"]) {
      asBun("windowFor", await rust("windowFor", m));
    }
  });

  it("a cut with the record of the person's words, then a cut of what was cut", async () => {
    const prose: Msg[] = [{ role: "user", content: "request" }];
    for (let i = 0; i < 60; i++) {
      prose.push({ role: "assistant", content: `work ${i} ${"x".repeat(1_000)}` });
      prose.push({ role: "user", content: i % 3 ? `notice ${i}` : `wow ${i}` });
    }
    const personWords = [{ at: "2026-12-25T18:03:09.000Z", text: "request" }, ...Array.from({ length: 20 }, (_, i) => ({ text: `wow ${i * 3}` }))];
    for (const windowTokens of [20_000, 4_000]) {
      const o = { windowTokens, personWords };
      const once = await rust("compact", prose, o);
      expect(once.droppedMessages).toBeGreaterThan(0);
      expect(fields(once)).toEqual(bunSaid("compact"));
      const tighter = { windowTokens: windowTokens / 4, personWords };
      const cutOnce = JSON.parse(once.messages);
      expect(fields(await rust("compact", cutOnce, tighter))).toEqual(bunSaid("compact again"));
      expect(fields(await rust("compactToBudget", prose, windowTokens, personWords))).toEqual(bunSaid("compactToBudget"));
    }
  });

  it("compact over windows, ratios and ceilings", async () => {
    const options: Array<{ windowTokens?: number; charsPerToken?: number; overheadChars?: number; compactAt?: number; compactTo?: number; clipAt?: number }> = [
      {}, { windowTokens: 200_000 }, { windowTokens: 20_000 }, { windowTokens: 4_000, charsPerToken: 2.2 }, { windowTokens: 100 },
      { windowTokens: 50_000, overheadChars: 40_000, compactAt: 0.2, compactTo: 0.1, clipAt: 0.85 }, { charsPerToken: 1.5 },
    ];
    let cut = 0;
    // `[]` is left out: over its ceiling, Bun's `clipTailResults` puts `undefined` in it and throws.
    for (const h of HISTORIES.filter((h) => h.length > 0)) {
      for (const o of options) {
        const mine = await rust("compact", h, o);
        cut += mine.droppedMessages;
        expect(fields(mine)).toEqual(bunSaid("compact"));
        // Compacting what was compacted: the lightened arguments stay as they are.
        const lighter = JSON.parse(mine.messages);
        expect(fields(await rust("compact", lighter, o))).toEqual(bunSaid("compact again"));
      }
      for (const budget of [1000, 30_000]) {
        expect(fields(await rust("compactToBudget", h, budget))).toEqual(bunSaid("compactToBudget"));
      }
    }
    expect(cut).toBeGreaterThan(0);
  });

  it("image budget and stripping", async () => {
    const image = (i: number, data: string): Msg => ({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: `i${i}`, content: [{ type: "text", text: `shot ${i}.png (1x1, image attached)` }, { type: "image", source: { type: "base64", media_type: "image/png", data } }] }],
    });
    const cases = [
      [], Array.from({ length: 20 }, (_, i) => image(i, "AAAA")), Array.from({ length: 23 }, (_, i) => image(i, "AAAA")),
      Array.from({ length: 4 }, (_, i) => image(i, "A".repeat(6 * 1024 * 1024))), HISTORIES[6]!,
    ];
    for (const h of cases) {
      expect(fields(await rust("enforceImageHistoryBudget", h))).toEqual(bunSaid("enforceImageHistoryBudget"));
      asBun("stripAllImages", await rust("stripAllImages", h));
    }
  }, 60_000);
});

describe("context window policy", () => {
  const http = (status: number, message: string) => ({ name: "ApiHttpError", status, message, body: message });

  async function same(op: "compactIfNeeded" | "recoverFromFullContext" | "recoverFromImageFailure", input: any) {
    const bun = bunSaid<{ done: Record<string, any>; events: unknown }>(op);
    const out = await rustWith(op, { op, ...input, calibration: input.calibration ?? { charsPerToken: 4, calibrated: false } });
    expect(fields(out.done)).toEqual(bun.done);
    expect(small(out.events)).toEqual(bun.events);
    return bun.done.result as boolean;
  }

  it("before sending, after a 400, after a refused image", async () => {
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

  it("messages, overhead and calibration", async () => {
    asBun("contextFullMessage", await rust("contextFullMessage", 250000, 200000, 2));
    const tools = [...CODING, { name: "mcp__a__b", description: "è", input_schema: {}, defer_loading: true }];
    for (const [t, system] of [[tools, "sys"], [[], undefined]] as const) {
      asBun("overheadCharsFor", await rust("overheadCharsFor", t, system ?? null, "id"));
    }
    for (const h of HISTORIES) {
      for (const usage of [{ input: 100, cacheRead: 5000, cacheWrite: 7 }, { input: 1, cacheRead: 0, cacheWrite: 0 }]) {
        asBun("calibrateFrom", await rust("calibrateFrom", { charsPerToken: 4, calibrated: false }, 9000, usage, h));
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

  it("the rebuilt history", async () => {
    for (const thread of THREADS) {
      for (const [rows, window] of [[1, REHYDRATE_TOKENS], [2, null], [1, 2_000]] as const) {
        asBun("historyFromPersistedThread", await rust("historyFromPersistedThread", thread, rows, window));
      }
    }
  });

  it("from the store, its failure included", async () => {
    const stored = [
      { id: "u1", role: "user", content: "q" },
      { id: "a1", role: "assistant", content: 5, partial: 0, toolCalls: null },
      { id: "s", role: "user", content: null, blocks: [{ kind: "steered", into: "a1" }] },
      { id: "s2", role: "user", content: "mid", blocks: [{ kind: "steered", into: "a1" }] },
      { id: "u2", role: "user", content: "now" },
    ];
    storeRows = stored;
    asBun("rehydrateHistory", await rust("rehydrateHistory", "k", true));
    storeRows = new Error("db gone");
    asBun("rehydrateHistory", await rust("rehydrateHistory", "k", true));
    asBun("rehydrateHistory", await rust("rehydrateHistory", "k", false));
  });

  it("names and ids the API accepts", async () => {
    for (const n of [undefined, "", "ok_name-1", "\"a b\": c…", "___", "é€", "x".repeat(129), "  lead  "]) {
      asBun("apiToolName", await rust("apiToolName", n ?? null));
    }
    for (const id of ["", "toolu_01", "a:b", "😀", "é.è"]) asBun("apiToolId", await rust("apiToolId", id));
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
  it("verdicts", async () => {
    for (const e of errors) asBun("classifyFailure", await rust("classifyFailure", e));
  });

  it("retry-after, backoff, the last message", async () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    for (const h of [null, "", "0", "3", " 2.5 ", "0.0005", "9999", "Thu, 01 Jan 2026 00:00:07 GMT", "Wed, 31 Dec 2025 00:00:00 GMT", "Thursday, 01-Jan-26 00:00:09 GMT", "2026-01-01T00:00:12Z", "2026-01-01T00:00:12.5Z", "soon"]) {
      asBun("parseRetryAfter", await rust("parseRetryAfter", h, now));
    }
    const policy = { maxAttempts: 28, baseMs: 500, capMs: 30_000 };
    for (const attempt of [1, 2, 7, 28, 2000]) {
      for (const after of [null, 100, 45_000]) asBun("backoffMs", await rust("backoffMs", attempt, policy, after));
    }
    for (const [n, ms] of [[1, 0], [2, 499], [3, 1500], [10, 122_400]] as const) asBun("exhaustedMessage", await rust("exhaustedMessage", "m", n, ms));
  });

  it("the round loop", async () => {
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
      // The time left until a far reset is read from each side's own clock.
      const timeless = (r: any) => {
        if (r.error?.retryAfterMs > 1e9) r.error.retryAfterMs = "until the reset";
        return r;
      };
      expect(timeless(await rust("retryRound", { ...c, policy }))).toEqual(bunSaid("retryRound"));
    }
  });
});

describe("blocks, ends and results", () => {
  it("forApi, roundEnd, usage, the log line", async () => {
    const blocks = [
      { type: "text" }, { type: "text", text: "t", input: {} }, { type: "tool_use", id: "i", name: "n", text: "" },
      { type: "thinking", thinking: "th", signature: "" }, { type: "thinking", signature: "s", text: "" }, { type: "redacted_thinking", data: "d" },
    ] as Block[];
    asBun("forApi", await rust("forApi", blocks));
    for (const reason of [null, "end_turn", "tool_use", "max_tokens", "refusal", "pause_turn"]) {
      for (const [uses, count] of [[0, 0], [0, 2], [1, 1]] as const) {
        for (const details of [null, {}, { explanation: "  why " }, { explanation: " ", category: "cyber" }]) {
          asBun("roundEnd", await rust("roundEnd", reason, uses, count, details));
        }
      }
    }
    const usage = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cacheWrite1h: 5 };
    asBun("toProviderUsage", await rust("toProviderUsage", usage));
    for (const sessionId of [undefined, "s"]) {
      const args = { at: "now", sessionId, round: 2, usage, compacted: !!sessionId };
      asBun("formatNativeRoundLog", await rust("formatNativeRoundLog", args));
    }
  });

  it("tool results, clipped and with images", async () => {
    const cases: any[] = [
      { content: "ok" }, { content: "y".repeat(60_000) }, { content: "x", references: ["mcp__a__b", "c"] }, { content: "x", references: [], images: [] },
      { content: "a.png (200x100, image attached)", images: [{ mediaType: "image/png", data: PNG, label: "a.png" }] },
      { content: "c", images: [{ mediaType: "image/png", data: Buffer.from("nope").toString("base64"), label: "b.png" }] },
      { content: "c", images: [{ mediaType: "x", data: Buffer.from("<svg width='2' height='2'></svg>").toString("base64"), label: "v.svg" }, { mediaType: "image/png", data: PNG, label: "a" }] },
    ];
    for (const c of cases) {
      asBun("toolResultContent", await rust("toolResultContent", c));
    }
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

const TOOLS_MCP = [...CODING, { name: "mcp__s__one", description: "one", input_schema: { type: "object" } }, { name: "mcp__s__two", description: "two", input_schema: { type: "object" } }];

it("request bodies and the history they leave", async () => {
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
    expect(fields(mine)).toEqual(bunSaid("buildRoundRequest"));
  }
});

it("keep-alive and probe send the same request", async () => {
  const h: Msg[] = [{ role: "user", content: "q" }, { role: "assistant", content: [{ type: "text", text: "a" }] }];
  const reply = { body: sse([start({ input_tokens: 1, cache_read_input_tokens: 2, cache_creation_input_tokens: 3 })]) };
  const failed = { status: 429, body: "no".repeat(400) };
  const spec = { model: "claude-sonnet-4-5[1m]", effort: "high", system: "s" };
  for (const r of [reply, failed, { body: "data: {}\n" }]) {
    const bunRequest = bunSaid("request");
    script = [r];
    requests = [];
    const got = (await rustWith("pingPromptCache", { ...spec, history: h, tools: TOOLS_MCP, workspace: ws })).done;
    asBun("pingPromptCache", got);
    expect(requests.map(fields)).toEqual([bunRequest]);
  }
  for (const status of [200, 400]) {
    requests = [];
    const bunRequest = bunSaid("probe request");
    script = [{ status, body: "" }];
    requests = [];
    asBun("probeModel", await rust("probeModel", "claude-sonnet-5-5"));
    expect(requests.map(fields)).toEqual([bunRequest]);
  }
});

interface Turn {
  replies: Reply[];
  history?: Msg[];
  opts?: Record<string, any>;
  abortOn?: string;
  setup?: () => void;
}

/** The engine over a script: what it sends, tells and leaves behind is what Bun's loop did. */
async function turn(c: Turn) {
  // Unmarked copies of the tools, as Bun's loop was given them when it was recorded.
  const base = {
    model: "claude-haiku-4-5", sessionId: "s1", autonomy: "auto-apply", ...c.opts,
    tools: JSON.parse(unmarked(c.opts?.tools ?? CODING)),
  };
  const history = c.history ?? [{ role: "user", content: "read notes.txt" }];
  const policy = { maxAttempts: 4, baseMs: 1, capMs: 4 };

  const bun = bunSaid<{ events: unknown; done: unknown; sent: unknown[] }>("turn");
  scripted = {};
  c.setup?.();
  script = clone(c.replies);
  requests = [];
  const mine = await rustWith("turn", { ...base, history, workspace: ws, retryPolicy: policy, abortOn: c.abortOn });
  if (mine.done.error) mine.done.error = { name: mine.done.error.name, message: mine.done.error.message };

  expect(requests.map(fields)).toEqual(bun.sent as never);
  expect(mine.events.map(small)).toEqual(bun.events as never);
  expect(fields(mine.done)).toEqual(bun.done as never);
  return { events: mine.events, bun: mine.done, sent: requests };
}

describe("whole turns against the same fake model", () => {
  it("four rounds: thinking, several tools, a denial, images, nudge, steer, reminder", async () => {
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
        { body: sse([start(), ...tool(0, "t6", "bash", J({ command: "printf hi", cwd: "." })), ...tool(1, "t7", "tool_search", J({ query: "select:mcp__s__one" })), ...tool(2, "t8", "ask_user_question", J({ questions: [{ question: "q", class: "decision", options: [{ label: "a" }, { label: "b" }] }] })), end("tool_use")]) },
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

  it("hooks, a sub-agent's denial, an MCP call", async () => {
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

  it("retries: overload in a 200, then a 529", async () => {
    await turn({ replies: [{ body: sse([{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }]) }, { status: 529, body: "busy", headers: { "retry-after": "0" } }, answer("hi")] });
  });

  it("give-ups: a 400, an error after text, attempts spent", async () => {
    await turn({ replies: [{ status: 400, body: J({ error: { message: "bad" } }) }] });
    await turn({ replies: [{ body: sse([start(), ...say(0, "partial"), { type: "error", error: { type: "overloaded_error" } }]) }] });
    await turn({ replies: [...Array(3).fill({ status: 503, body: "down" }), { status: 500, body: "x" }] });
  });

  it("a 401 renews nothing: the message says how", async () => {
    await turn({ replies: [{ status: 401, body: "revoked" }] });
  });

  it("no response headers: retried on a new socket, given up after three", async () => {
    const stuck = { delayMs: 400, body: "" };
    await turn({ replies: [stuck, answer("here")], opts: { headersTimeoutMs: 60 } });
    await turn({ replies: [stuck, stuck, stuck, answer("never")], opts: { headersTimeoutMs: 60 } });
  });

  it("a Stop during the wait for a retry", async () => {
    const { bun } = await turn({ replies: [{ status: 529, body: "busy" }, answer("never")], abortOn: "onRetry" });
    expect(bun.error).toEqual({ name: "AbortError", message: "user" });
  });

  it("the output cap: in prose, then inside a call", async () => {
    await turn({ replies: [answer("first half ", "max_tokens"), answer("second half")] });
    await turn({
      replies: [{ body: sse([start(), ...say(0, "Writing."), open(1, { type: "tool_use", id: "w", name: "write_file", input: {} }), delta(1, { type: "input_json_delta", partial_json: "{\"path\":\"a\",\"content\":\"xx" }), close(1), end("max_tokens")]) }, answer("fine")],
      opts: { maxTokens: 2000 },
    });
    await turn({ replies: Array(5).fill(answer("more ", "max_tokens")) });
  });

  it("ends: refusal, a cut call, nothing at all", async () => {
    await turn({ replies: [{ body: sse([start(), end("refusal", 0, { stop_details: { type: "refusal", category: "cyber", explanation: "No." } })]) }] });
    await turn({ replies: [{ body: sse([start(), ...tool(0, "t", "read_file", "{}")]) }] });
    await turn({ replies: [{ body: sse([start()]) }] });
  });

  it("a full context and a refused image are recovered", async () => {
    await turn({ history: history(21, 10), replies: [{ status: 400, body: "prompt is too long: 250000 tokens > 200000 maximum" }, answer("after")] });
    await turn({ history: history(22, 40), replies: [{ status: 413, body: "too large" }, answer("after")] });
    await turn({ history: history(23, 3), replies: [{ status: 400, body: "prompt is too long: 9 tokens > 5 maximum" }, { status: 400, body: "prompt is too long: 9 tokens > 5 maximum" }, { status: 400, body: "prompt is too long: 9 tokens > 5 maximum" }] });
  }, 60_000);

  it("compaction at the start of a turn", async () => {
    const { events } = await turn({ history: [...history(31, 20), { role: "user", content: "now" }], replies: [answer("ok")], opts: { compactAtTokens: 2000 } });
    expect(events.map((e) => e[0])).toContain("onCompaction");
  }, 60_000);

  it("a Stop while a tool runs keeps what ran", async () => {
    for (const abortOn of ["onToolResult", "onTextDelta"]) {
      await turn({ replies: [{ body: sse([start(), ...say(0, "Going."), ...tool(0 + 1, "a", "read_file", J({ path: "notes.txt" })), ...tool(2, "b", "read_file", J({ path: "notes.txt" })), end("tool_use")]) }, answer("never")], abortOn });
    }
  });

  it("no credential, spent accounts, a failed renewal", async () => {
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
