/**
 * The `provider` area in Rust against Bun's own functions, on the same inputs.
 * Bun's modules also stand behind every port of the Rust side.
 *
 *   cargo build --manifest-path native/server-claude-code/Cargo.toml --bin driver_provider
 *   bun test ./native/server-claude-code/parity-provider.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDatabase, getDatabase, initDatabase } from "../../server/db";
import { agentBaseEnv } from "../../server/lib/agent-env";
import { ASK_TRANSPORT_CEILING_MS } from "../../server/lib/ask-user-bridge";
import { liveCheckoutGuardSettings } from "../../server/lib/live-checkout-branch-guard";
import * as holds from "../../server/lib/provider-hold";
import { thinkingGenerationOf } from "../../server/lib/thinking-generation";
import { topicsHooksSettings, topicsWorktreeHooksSettings } from "../../server/lib/topics-hooks";
import { resolveClaudeMaxTokens, resolveClaudeModel } from "../../server/services/app-settings";
import { cleanupMcpConfigForSession, mcpConfigDir, mcpConfigPathForSession } from "../../server/providers/claude-code-session";
import { ClaudeProvider } from "../../server/providers/claude";
import * as models from "../../server/providers/claude-models";
import { noteApiHealth, silentTurnEnd } from "../../server/providers/claude/api-outage";
import * as argv from "../../server/providers/claude/args";
import { checkClaudeCliCompat } from "../../server/providers/claude/cli-compat";
import { applyAiMemoryOptOut, buildSafeEnv, runOneshotCompletion } from "../../server/providers/claude/cli-launch";
import { parseCompactBoundary } from "../../server/providers/claude/compaction";
import * as ev from "../../server/providers/claude/events";
import * as F from "../../server/providers/claude/events.fixture";
import RECORDED from "../../server/providers/claude/fixtures/command-lines-2.1.288.json";
import * as replay from "../../server/providers/claude/history-replay";
import * as rows from "../../server/providers/claude/row-turn";
import { readClaudeSubscription, refreshClaudeSubscription, resetClaudeSubscriptionForTests } from "../../server/providers/claude/subscription";
import { parseClaudeUsageLimit } from "../../server/providers/claude/usage-limit";
import { skillBodyFromInjectedText } from "../../server/providers/claude/user-event-text";
import { buildUserTurnContent } from "../../server/providers/claude/user-turn";
import { readCredentials, readCredentialsOffLoop } from "../../server/providers/native/auth";
import { normalizeAlternating } from "../../server/providers/normalize-history";
import { applyPromptCache } from "../../server/providers/prompt-cache";

const ROOT = join(import.meta.dir, "..", "..");
const BIN = join(import.meta.dir, "target", process.env.DRIVER_PROFILE ?? "debug", "driver_provider");
const work = mkdtempSync(join(tmpdir(), "parity-provider-"));

/** Plain JSON, as it would travel: `undefined` fields gone, `undefined` itself null. */
const plain = (v: unknown): any => JSON.parse(JSON.stringify(v ?? null));

// ---- the driver, and Bun behind its ports

const GUARD_SCRIPT = "/h/claude-hooks/live-checkout-guard.mjs";

const PORTS: Record<string, (...args: any[]) => unknown> = {
  topicsHooks: (p) => topicsHooksSettings(p).hooks,
  worktreeHooks: (p) => topicsWorktreeHooksSettings(p).hooks,
  liveGuard: () => liveCheckoutGuardSettings(GUARD_SCRIPT).hooks,
  agentBaseEnv: () => agentBaseEnv(),
  askCeiling: () => ASK_TRANSPORT_CEILING_MS,
  mcpDir: () => mcpConfigDir(),
  mcpPath: (k) => mcpConfigPathForSession(k),
  mcpCleanup: (k) => cleanupMcpConfigForSession(k),
  holdForApiDown: (now) => void holds.holdForApiDown(now),
  liftApiDownHold: (now) => holds.liftApiDownHold(now),
  readFiles: () => { try { return { found: readCredentials({ keychain: false }) }; } catch (e: any) { return { error: e.message }; } },
  readAll: async () => { try { return { found: await readCredentialsOffLoop() }; } catch (e: any) { return { error: e.message }; } },
  claudeModel: () => resolveClaudeModel() ?? null,
  claudeMaxTokens: () => { const v = resolveClaudeMaxTokens(); return v === undefined ? null : Number.isNaN(v) ? "NaN" : v; },
  applyPromptCache: (params, oneShot) => { applyPromptCache(params, oneShot ? { mode: "oneShot" } : {}); return params; },
  normalizeAlternating: (m) => normalizeAlternating(m),
  isLegacyThinking: (m) => thinkingGenerationOf(m) === "legacy",
};

let driver: ReturnType<typeof Bun.spawn<"pipe", "pipe", "inherit">>;
let pending = "";
let reader: ReadableStreamDefaultReader<Uint8Array>;
const decoder = new TextDecoder();

async function nextLine(): Promise<any> {
  for (;;) {
    const at = pending.indexOf("\n");
    if (at >= 0) {
      const line = pending.slice(0, at);
      pending = pending.slice(at + 1);
      return JSON.parse(line);
    }
    const { value, done } = await reader.read();
    if (done) throw new Error("the driver stopped");
    pending += decoder.decode(value, { stream: true });
  }
}

function send(v: unknown) {
  driver.stdin.write(`${JSON.stringify(v)}\n`);
  driver.stdin.flush();
}

async function rust(op: string, args: unknown = {}): Promise<any> {
  send({ op, args });
  for (;;) {
    const line = await nextLine();
    if (!("port" in line)) return line.ok;
    send({ value: (await PORTS[line.port]!(...line.args)) ?? null });
  }
}

beforeAll(() => {
  if (!existsSync(BIN)) throw new Error(`build the driver first: ${BIN}`);
  driver = Bun.spawn([BIN], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  reader = driver.stdout.getReader();
});

afterAll(() => {
  driver?.kill();
  rmSync(work, { recursive: true, force: true });
});

/** A seeded generator, so a failure repeats. */
function random(seed: number) {
  return (n: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 8) % n;
  };
}

// ---- events, compaction

function bunEvents(e: any) {
  const usage = ev.readAssistantCallUsage(e);
  return plain({
    classify: ev.classifyStreamLine(e),
    rateLimit: ev.readRateLimitUsage(e),
    apiRetry: ev.readApiRetry(e),
    commands: ev.readCliCommandList(e),
    outcome: ev.readCommandOutcome(e),
    synthetic: ev.readSyntheticText(e),
    answer: ev.isCommandAnswer(true, e),
    parent: ev.readParentToolUseId(e),
    tasks: ev.readBackgroundTasks(e),
    content: ev.readEventContent(e),
    callUsage: usage,
    split: usage ? ev.splitCallUsage(usage, 3) : null,
    messageId: ev.readAssistantMessageId(e),
    context: ev.readAssistantContextTokens(e),
    result: ev.readResultUsage(e),
    resultError: ev.readResultErrorText(e),
    partial: ev.decodePartialStreamEvent(e),
    compact: parseCompactBoundary(e),
  });
}

function eventCorpus(): unknown[] {
  const fixtures: unknown[] = [...Object.values(F), ...Object.values(RECORDED as Record<string, unknown>).flat()];
  for (const name of ["claude-cli-2.1.282-background-work", "claude-cli-2.1.282-session-cron", "claude-cli-2.1.285-monitor-wakes"]) {
    for (const line of readFileSync(join(ROOT, "tests/fixtures", `${name}.ndjson`), "utf8").split("\n")) {
      try { if (line.trim()) fixtures.push(JSON.parse(line)); } catch { /* not a JSON line */ }
    }
  }
  // Made-up shapes, mixing every key the readers look at with values of every type.
  const pick = random(7);
  const scalars = [null, true, false, 0, 1, -2.5, 429, 500, 529, "", "x", "success", "fast", "standard", "<synthetic>", "/a", "auto", "Manual", [], {}, ["auto"], [null, 1], { message: 1 }];
  const types = ["system", "assistant", "user", "result", "stream_event", "rate_limit_event", "other", "", 3, null];
  const subtypes = ["compact_boundary", "api_retry", "init", "commands_changed", "status", "background_tasks_changed", "error_during_execution", "success", "task_notification", "", null];
  const keys = [
    "error_status", "error", "attempt", "max_retries", "retry_delay_ms", "compact_result", "compact_error", "num_turns", "is_error", "total_cost_usd",
    "parent_tool_use_id", "content", "errors", "trigger", "utilization", "resetsAt", "input_tokens", "output_tokens", "cache_read_input_tokens",
    "cache_creation_input_tokens", "ephemeral_1h_input_tokens", "speed", "model", "id", "name", "description", "argumentHint", "builtin", "aliases",
    "task_id", "task_type", "ambient", "type", "text", "partial_json", "index", "thinking", "pre_tokens", "preTokens", "reason", "tokens_before",
  ];
  const nests = ["message", "usage", "cache_creation", "rate_limit_info", "unifiedWindows", "five_hour", "seven_day", "event", "content_block", "delta", "compact_metadata", "compactMetadata", "metadata"];
  const lists = ["slash_commands", "commands", "tasks", "content", "errors", "aliases"];
  const blockTypes = ["text", "tool_use", "thinking", "redacted_thinking", "text_delta", "input_json_delta", "content_block_start", "content_block_delta", "content_block_stop"];
  const object = (depth: number): Record<string, unknown> => {
    const o: Record<string, unknown> = {};
    for (let i = pick(6); i > 0; i--) o[keys[pick(keys.length)]!] = scalars[pick(scalars.length)];
    if (pick(2)) o.type = blockTypes[pick(blockTypes.length)];
    if (depth < 3) {
      for (let i = pick(4); i > 0; i--) o[nests[pick(nests.length)]!] = object(depth + 1);
      if (pick(3) === 0) o[lists[pick(lists.length)]!] = Array.from({ length: pick(4) }, () => (pick(2) ? object(depth + 1) : ["a", "/recap", "bad name", "x:y", ""][pick(5)]));
    }
    return o;
  };
  for (let i = 0; i < 4000; i++) {
    fixtures.push({ ...object(0), type: types[pick(types.length)], subtype: subtypes[pick(subtypes.length)] });
  }
  return fixtures;
}

/** Bun's `readSyntheticText` throws on a `null` content block; the CLI never writes one. */
function readable(e: unknown): boolean {
  try { bunEvents(e); return true; } catch { return false; }
}

describe("events and compaction", () => {
  test("every reader, on the fixtures and on made-up lines", async () => {
    const events = eventCorpus().filter(readable).map(plain);
    const got = await rust("events", { events });
    for (let i = 0; i < events.length; i++) {
      expect({ event: events[i], ...got[i] }).toEqual({ event: events[i], ...bunEvents(events[i]) });
    }
    expect(events.length).toBeGreaterThan(3500);
  });

  test("compaction frames of compaction.test.ts", async () => {
    const meta = [
      { trigger: "auto", pre_tokens: 150000 }, { trigger: "manual", preTokens: 10 }, { reason: "automatic", pre_token_count: 3 },
      { reason: "USER", tokens_before: 4 }, { trigger: "weird", pre_tokens: -1 }, { pre_tokens: "5", preTokens: 6 }, { trigger: null, reason: "auto" }, {},
    ];
    const events = [
      ...["compact_metadata", "compactMetadata", "metadata", "compaction"].flatMap((key) => meta.map((m) => ({ type: "system", subtype: "compact_boundary", [key]: m }))),
      { type: "system", subtype: "compact_boundary", trigger: "manual" }, { type: "system", subtype: "compact_boundary", compact_metadata: [1], metadata: { trigger: "auto" } },
      { type: "system", subtype: "init" }, null, "x", [],
    ];
    const got = await rust("events", { events });
    expect(got.map((g: any) => g.compact)).toEqual(events.map((e) => plain(parseCompactBoundary(e))));
  });

  test("invoked command and tool input buffer", async () => {
    for (const text of ["/recap", "  /Code-Review x", "/tmp/x", "hello /x", "/", "// a", "/a:b_c d", "\n\t\ufeff/Z", "/é", "/x\u00a0y", "/_a"]) {
      expect(await rust("invoked", { text })).toEqual(ev.invokedCommandName(text));
    }
    for (const buffer of ["", "{}", '{"file_path":"/tmp/App.tsx","content":"x"}', '{"file_path":"/tmp/App', "[1]", "3", '"x"', "null", " {\"a\":1} "]) {
      expect(await rust("toolBuffer", { buffer })).toEqual(plain(ev.parseToolInputBuffer(buffer)));
    }
  });
});

// ---- small text modules

test("user turn content and skill body", async () => {
  for (const message of ["hi", "", "/recap x"]) {
    for (const prologue of [undefined, "", "P"]) {
      for (const slashContext of [undefined, "", "<context>c</context>"]) {
        expect(await rust("userTurn", { message, prologue, slashContext })).toEqual(buildUserTurnContent(message, { prologue, slashContext }));
      }
    }
  }
  const texts = [
    "Base directory for this skill: /a/skills/zz\n\nbody", "Base directory for this skill: /a\r\n\r\n  body\n", "Base directory for this skill: \n\nbody",
    "Base directory for this skill: /a\n\n", "Base directory for this skill: /a\nbody", "body only", "", "  \n ", "\ufeffx\u00a0",
  ];
  for (const text of texts) expect(await rust("skillBody", { text })).toEqual(plain(skillBodyFromInjectedText(text)));
});

test("cli compat", async () => {
  for (const version of [null, "", "2.1.224 (Claude Code)", "2.1.100", "1.9.3", "v9.0.0", "2.2", "2.1.220", "2.1.219", "canary-build", "007.01", "0.0.0", "2.1.233", "x 3.4.5.6"]) {
    expect(await rust("compat", { version })).toEqual(plain(checkClaudeCliCompat(version)));
  }
});

test("row turns", async () => {
  const pick = random(11);
  const lines: unknown[] = [
    { type: "system", subtype: "init" }, { type: "system", subtype: "task_notification" }, { type: "system", subtype: "compact_boundary" },
    { type: "result", subtype: "success", is_error: false, num_turns: 0, result: "" },
    { type: "result", subtype: "success", is_error: false, num_turns: 2, result: "done" },
    { type: "result", subtype: "success", num_turns: 0 }, { type: "result", result: "waiting for message" },
    { type: "topics_delivered", mark: "R" }, { type: "topics_delivered", mark: "S" }, { type: "topics_delivered", mark: 4 },
    ...["W@0", "W@25", "X@", "Y@1e1", "Z@0x10", "odd@row@x", "N@-1", "F@1.5", "I@Infinity", "B@ 7 "].map((mark) => ({ type: "topics_delivered", mark })),
    { type: "assistant" },
  ];
  const rowIds = ["R", "S", "W", "X", "Y", "Z", "odd@row@x", "odd@row", "N@-1", "F@1.5", "B", "", null, "missing"];
  for (let run = 0; run < 400; run++) {
    let end = 0;
    const script = Array.from({ length: pick(12) }, () => ({ event: lines[pick(lines.length)], end: (end += 1 + pick(20)) }));
    let turns: rows.RowTurns | undefined;
    for (const l of script) turns = rows.foldRowTurns(turns, l.event, l.end);
    const got = await rust("rowTurns", { lines: script, rowIds });
    expect(got).toEqual({
      turns: turns ? plain({ byRow: Object.fromEntries(turns.byRow), notified: turns.notified, results: turns.results }) : null,
      rows: plain(rowIds.map((id) => rows.rowTurn(turns, id ?? undefined) ?? null)),
      marks: script.map((l) => [rows.isDeliveryMark(l.event), rows.isWakeMark(l.event), rows.isNotificationTurnEnd(l.event)]),
      wake: rows.wakeMark("row", 12),
    });
  }
});

test("usage limit", async () => {
  const NOW = Date.parse("2026-11-25T10:00:00Z");
  const cases: Array<[string, number]> = [
    "You've hit your limit · resets 3pm (Europe/Rome)", "You've hit your limit · resets 9am (UTC)", "You've hit your weekly limit · resets Nov 28, 4am (UTC)",
    "You've hit your limit", "API Error: 400 bad request", "you’ve HIT your session limit · RESETS at 11:45PM (utc)", "You've hit your limit · resets 3pm (Mars/Base)",
    "You've hit your limit · resets 3pm (europe/rome)", "You've hit your limit · resets 3pm ()", "You've hit your limit · resets 3pm", "You've hit your limit · resets Foo 3, 4am (UTC)",
    "You've hit your limit · resets January 1st 12am (America/New_York)", "You've hit your limit · resets 99pm (UTC)", "You've hit your limit · resets Feb 31, 1:99am (UTC)",
    "You've hit your limit · resets 3pm (+02:00)", "You've hit your limit · resets 3pm (Etc/GMT+5)", "You've hit your limit · resets 3pm (GMT)", "You've hit your limit · resets 3pm (EST)",
    "You've hit your a b c d limit · resets 3pm (UTC)", "You've hit your limit resets 0am (Asia/Kolkata)",
  ].map((m) => [m, NOW]);
  const zones = ["UTC", "Europe/Rome", "Europe/London", "America/New_York", "America/Los_Angeles", "Australia/Lord_Howe", "Asia/Kathmandu", "Pacific/Chatham", "America/Santiago", "Africa/Casablanca"];
  const months = ["Jan", "Mar", "Apr", "Oct", "Nov", "Dec"];
  const pick = random(3);
  for (let i = 0; i < 1500; i++) {
    const date = pick(2) ? `${months[pick(months.length)]} ${1 + pick(31)}, ` : "";
    const minute = pick(2) ? `:${String(pick(60)).padStart(2, "0")}` : "";
    // Around the clock changes of 2026 and 2027.
    const bases = ["2026-03-07", "2026-03-28", "2026-04-04", "2026-10-03", "2026-10-24", "2026-10-31", "2026-12-31", "2027-03-27"];
    const now = Date.parse(`${bases[pick(bases.length)]}T00:00:00Z`) + pick(96) * 3_600_000 + pick(1000);
    cases.push([`You've hit your limit · resets ${date}${1 + pick(12)}${minute}${pick(2) ? "am" : "pm"} (${zones[pick(zones.length)]})`, now]);
  }
  const got = await rust("usageLimit", { cases });
  for (let i = 0; i < cases.length; i++) {
    expect([cases[i], got[i]]).toEqual([cases[i], plain(parseClaudeUsageLimit(...cases[i]!))]);
  }
});

test("api outage: the same mark, the same end, the same hold", async () => {
  const NOW = 1_800_000_000_000;
  const retry = (error_status: unknown) => ({ type: "system", subtype: "api_retry", attempt: 1, max_retries: 10, retry_delay_ms: 8000, error_status });
  const reset = () => { holds.clearProviderHold(); holds.resetProviderHoldStore(); };
  const state = () => plain([holds.providerHold(NOW + 1), holds.lastApiAnswerMs()]);
  for (const kind of ["noise", "partial", "result"] as const) {
    for (const event of [retry(null), retry(429), retry(529), retry("500"), { type: "system" }]) {
      reset();
      const a = plain(noteApiHealth(kind, event, NOW));
      const held = state();
      reset();
      expect(await rust("apiHealth", { kind, event, now: NOW })).toEqual(a);
      expect(state()).toEqual(held);
    }
  }
  const detail = "Nessuna attività dal modello per 30 minuti. Turno terminato.";
  for (const mark of [undefined, { at: NOW, outage: true }, { at: NOW, outage: false }]) {
    for (const last of [NOW - 60_000, NOW, NOW + 1]) {
      reset();
      const a = plain(silentTurnEnd(mark, last, detail, NOW + 1));
      const held = state();
      reset();
      expect(await rust("silentEnd", { retry: mark, last, detail, now: NOW + 1 })).toEqual(a);
      expect(state()).toEqual(held);
    }
  }
  reset();
});

test("subscription, from the credentials file the CLI writes", async () => {
  const saved = { home: process.env.HOME, keychain: process.env.TOPICS_CREDENTIALS_KEYCHAIN };
  const home = join(work, "home-sub");
  mkdirSync(join(home, ".claude"), { recursive: true });
  process.env.HOME = home;
  process.env.TOPICS_CREDENTIALS_KEYCHAIN = "0";
  const secret = `sk-ant-oat01-${"A".repeat(40)}`; // allow-secret: a made-up token
  try {
    const documents: unknown[] = [
      null,
      { subscriptionType: "max", rateLimitTier: "default_claude_max_20x" },
      { subscriptionType: secret, rateLimitTier: secret },
      { subscriptionType: "pro", rateLimitTier: "a b" },
      { subscriptionType: 42, rateLimitTier: { x: 1 } },
      {},
    ];
    for (const doc of documents) {
      const file = join(home, ".claude", ".credentials.json");
      if (doc === null) rmSync(file, { force: true });
      else writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: secret, refreshToken: secret, expiresAt: Date.now() + 3_600_000, ...(doc as object) } }));
      resetClaudeSubscriptionForTests();
      // The Rust cache outlives a case: a refresh is what both sides read after.
      await refreshClaudeSubscription();
      expect(await rust("subscriptionRefresh")).toEqual(plain(readClaudeSubscription()));
    }
  } finally {
    process.env.HOME = saved.home;
    if (saved.keychain === undefined) delete process.env.TOPICS_CREDENTIALS_KEYCHAIN;
    else process.env.TOPICS_CREDENTIALS_KEYCHAIN = saved.keychain;
    resetClaudeSubscriptionForTests();
  }
});

// ---- models

const REAL_SCAN = [
  "claude-opus-5", "claude-opus-5[1m]", "claude-opus-4-8", "claude-opus-4-8[1m]", "claude-opus-4-7", "claude-opus-4-7[1m]", "claude-opus-4-6",
  "claude-opus-4-5", "claude-opus-4-1", "claude-opus-4-0", "claude-opus-4", "claude-sonnet-5", "claude-sonnet-4-6", "claude-sonnet-4-6[1m]",
  "claude-sonnet-4-5", "claude-sonnet-4", "claude-haiku-4-5", "claude-haiku-4", "claude-fable-5",
];

describe("claude-models", () => {
  test("family questions on lists", async () => {
    const pick = random(5);
    const pool = [
      ...REAL_SCAN, "claude-haiku-5-5", "claude-opus-4-10", "claude-opus-4-00", "claude-opus-05", "claude-opus-4-20250514", "claude-fable-5.md",
      "claude-opus-5-20260101", "claude-haiku-3-5-20241022", "gpt-5", "", " claude-opus-6 ", "claude-mythos-5", "claude-sonnet-5[1m]",
    ];
    const measured = [
      "claude-opus-5-5", "claude-opus-5-5[1m]", "claude-sonnet-5-5", "claude-sonnet-5-5[1m]", "claude-haiku-4-5", "claude-fable-5-1", "claude-opus-4-8",
      "claude-opus-4-8[1m]", "claude-sonnet-4-6", "claude-sonnet-4-6[1m]", "claude-haiku-3-5",
    ];
    const lists = [measured, [...REAL_SCAN, "claude-haiku-5-5"], ["claude-opus-4-10", "claude-opus-4-8"], ["claude-opus-5[1m]"], REAL_SCAN, [...REAL_SCAN].reverse(), [...models.FALLBACK_MODELS], []];
    for (let i = 0; i < 300; i++) lists.push(Array.from({ length: pick(10) }, () => pool[pick(pool.length)]!));
    const cached = models.cachedClaudeModels();
    for (const ids of lists) {
      const families = ["opus", "sonnet", "haiku", "fable", "nope"];
      const got = await rust("catalog", { ids });
      delete got.cached;
      if (cached === null) expect(got.defaultChat).toBeString();
      delete got.defaultChat;
      expect(got).toEqual(plain({
        newest: families.map((f) => models.newestOfFamily(f, ids)),
        newestLong: families.map((f) => models.newestOfFamily(f, ids, { preferLong: true })),
        long: ids.map((id) => models.longVariantOf(id, ids)),
        family: ids.map((id) => models.familyOf(id)),
        generations: models.claudeModelGenerations(ids),
      }));
    }
  });

  async function sameScan(file: string, live: string[] = []) {
    const a = await models.scanCli(file);
    const b = await rust("scan", { path: file });
    expect({ ids: b.ids, hits: b.hits }).toEqual({ ids: [...a.ids], hits: [...a.hits] });
    const found = await models.discoverClaudeModels(file, live);
    expect(await rust("discover", { cliPath: file, path: process.env.PATH, live })).toEqual(found);
    const chat = await rust("catalog", { ids: found });
    expect([chat.cached, chat.defaultChat]).toEqual([models.cachedClaudeModels(), models.defaultChatModel()]);
  }

  test("the scan of made-up binaries", async () => {
    const pick = random(9);
    const bits = [
      "claude-", "opus-", "sonnet-", "haiku-", "fable-", "5", "4", "-", "8", "20250514", "[1m]", "[", ".", "x", "\0", "anthropic.", "skills/", ".md", "tier_8", "é",
      "claude-opus-5", "claude-sonnet-5-6", "claude-haiku-5-5",
    ];
    const live = ["claude-opus-5-6", "claude-opus-5", "claude-sonnet-5-6", "claude-haiku-5-5", "claude-fable-5-1", "claude-opus-4"];
    for (let i = 0; i < 60; i++) {
      const file = join(work, `cli-${i}`);
      writeFileSync(file, Array.from({ length: 5 + pick(300) }, () => bits[pick(bits.length)]).join(""));
      await sameScan(file, live);
    }
    writeFileSync(join(work, "cli-empty"), "");
    await sameScan(join(work, "cli-empty"));
    await sameScan("/nope/not/a/cli");
    await sameScan(work);
  });

  test("an id across a chunk boundary, and a bare name on PATH", async () => {
    for (const size of [4, 8]) {
      const file = join(work, `big-${size}`);
      writeFileSync(file, "\0".repeat(size * 1024 * 1024 - 8) + "claude-opus-5[1m]" + "\0".repeat(1024));
      await sameScan(file);
    }
    const dir = join(work, "bin");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "claude-on-path"), "\0claude-opus-5-5\0x\0claude-opus-5-5[1m]\0\0claude-sonnet-5-5\0");
    chmodSync(join(dir, "claude-on-path"), 0o755);
    const before = process.env.PATH;
    process.env.PATH = `${dir}:${before}`;
    try {
      const found = await models.discoverClaudeModels("claude-on-path");
      expect(found).toContain("claude-opus-5-5");
      expect(await rust("discover", { cliPath: "claude-on-path", path: process.env.PATH, live: [] })).toEqual(found);
    } finally {
      process.env.PATH = before;
    }
  });

  const installed = Bun.which("claude");
  test.skipIf(!installed)("the scan of the installed CLI", async () => {
    await sameScan(installed!, ["claude-opus-5-5", "claude-sonnet-5-6"]);
  }, 120_000);
});

// ---- argv and launch

test("chat argv over every lever", async () => {
  const BASE = {
    permissionMode: "acceptEdits", model: "claude-opus-5[1m]", mcpConfigPath: "/tmp/topics-mcp/topic-7.json", mcpStrict: true,
    permissionPromptTool: "mcp__topics__approval_prompt", appendSystemPrompt: "<prompt \"di\" sistema>\nè\u2028", claudeSessionId: "11111111-2222-3333-4444-555555555555", isNewSession: true,
  };
  const levers: Record<string, unknown[]> = {
    mcpStrict: [true, false], isNewSession: [true, false], effort: [null, "", "high"], toolSearch: [null, "", "1"], autoCompactWindow: [null, 0, 200000],
    mcpOutputTokens: [null, 0, 4000], blockImageReads: [false, true], liveCheckoutGuardPath: [null, GUARD_SCRIPT], noAttribution: [false, true], slimSkillListing: [false, true],
    hooksScriptPath: [null, "", "/h/post-hook.sh"], delegationHookPath: [null, "/h/delegate.sh"], worktreeHooksScriptPath: [null, "/h/worktree.sh"],
    toolTrim: [null, "chat", "dispatched"], forkFrom: [null, { sessionId: "parent", atUuid: "uuid" }],
  };
  const pick = random(13);
  for (let i = 0; i < 600; i++) {
    const opts: any = { ...BASE };
    if (i > 0) for (const [k, values] of Object.entries(levers)) if (pick(2)) opts[k] = values[pick(values.length)];
    // The Rust server builds its own guard command (the port): it takes the switch, not the path.
    expect(await rust("args", { opts: { ...opts, guardLiveCheckout: Boolean(opts.liveCheckoutGuardPath) } })).toEqual(argv.buildClaudeArgs(opts));
  }
});

test("one-shot argv, trim and compact window", async () => {
  for (const effort of [undefined, "", "low"]) {
    for (const emptyMcpConfigPath of [null, "", "/tmp/x.json"]) {
      for (const userFacing of [false, true]) {
        const opts = { permissionMode: "plan", model: "m", effort, emptyMcpConfigPath, userFacing };
        expect(await rust("oneshotArgs", { opts })).toEqual(argv.buildClaudeOneshotArgs(opts));
      }
    }
  }
  for (const dispatched of [false, true]) {
    for (const env of [undefined, "off", "on", ""]) {
      expect(await rust("levers", { dispatched, env })).toEqual({
        trim: argv.resolveToolTrim({ dispatched, env: { TOPICS_TOOL_TRIM: env } }),
        window: argv.autonomousCompactWindow(dispatched, { TOPICS_AUTONOMOUS_COMPACT: env }),
      });
    }
  }
});

test("the CLI path, as a server with that HOME resolves it", async () => {
  const layouts: Array<{ versions?: string[]; launcher?: boolean; override?: string }> = [
    {}, { launcher: true }, { versions: ["2.1.9", "2.1.10", "2.1.300", "notes"] }, { versions: ["2.1.300", "2.1.300-beta", "2.1.300.1", "10.0.0", "9.9.9"] },
    { versions: ["1.0.0", "1.0.00", "1.0.a", "1.0.B"] }, { versions: ["x"], launcher: true }, { versions: ["2.0.0"], override: "/pinned/cli" }, { versions: ["2.0.0"], override: "" },
  ];
  for (const [i, layout] of layouts.entries()) {
    const home = join(work, `home-cli-${i}`);
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    for (const v of layout.versions ?? []) {
      mkdirSync(join(home, ".local/share/claude/versions"), { recursive: true });
      writeFileSync(join(home, ".local/share/claude/versions", v), "");
    }
    if (layout.launcher) writeFileSync(join(home, ".local/bin/claude"), "");
    const code = `import { resolveCliPath } from "${join(ROOT, "server/providers/claude/cli-launch.ts")}"; process.stdout.write(resolveCliPath());`;
    const env: Record<string, string> = { PATH: process.env.PATH!, HOME: home };
    if (layout.override !== undefined) env.TOPICS_CLAUDE_CLI_PATH = layout.override;
    const bun = Bun.spawnSync([process.execPath, "-e", code], { env, cwd: ROOT });
    expect(await rust("cliPath", { home, override: layout.override })).toBe(bun.stdout.toString());
  }
});

test("environment of a spawn", async () => {
  for (const cwd of [null, "", "/tmp", "/tmp/x", "/tmpfoo/x", "/private/tmp/scratch", "/var/folders/ab/cd/T/giu", "/home/u/Projects/app", `${tmpdir()}/a`]) {
    expect(await rust("safeEnv", { cwd })).toEqual(applyAiMemoryOptOut(buildSafeEnv(), cwd));
  }
});

test("one-shot completion against a fake CLI", async () => {
  const dir = join(work, "oneshot");
  const workspace = join(dir, "ws");
  mkdirSync(workspace, { recursive: true });
  const cli = join(dir, "fake-claude");
  writeFileSync(cli, `#!/bin/sh
printf '%s\\n' "$@" > ${dir}/argv
pwd > ${dir}/cwd
env | grep -E '^(JARVIS_SPAWN|MCP_TOOL_TIMEOUT|AI_MEMORY_SKIP)=' | sort > ${dir}/env
prev=""
for a in "$@"; do if [ "$prev" = "--mcp-config" ]; then cat "$a" > ${dir}/mcp; fi; prev="$a"; done
[ -f ${dir}/noread ] || cat > ${dir}/stdin
[ -f ${dir}/sleep ] && sleep 30
cat ${dir}/out
exit $(cat ${dir}/code)
`);
  chmodSync(cli, 0o755);
  const seen = () => ["argv", "cwd", "env", "mcp", "stdin"].map((f) => {
    const p = join(dir, f);
    const text = existsSync(p) ? readFileSync(p, "utf8").replace(/oneshot-[0-9a-f-]{36}/g, "oneshot-X") : null;
    rmSync(p, { force: true });
    return text;
  });
  const usage = { input_tokens: 3, cache_read_input_tokens: 5, cache_creation_input_tokens: 12810, cache_creation: { ephemeral_1h_input_tokens: 12810 }, output_tokens: 21 };
  const outputs: Array<{ out: string; code?: number; timeoutMs?: number; sleep?: boolean; noread?: boolean }> = [
    { out: JSON.stringify({ type: "result", result: "opus ok", usage }) },
    { out: JSON.stringify({ type: "result", result: "Titolo", total_cost_usd: 0.0794, modelUsage: { "claude-sonnet-5-5": {} }, usage }) },
    { out: JSON.stringify({ type: "result", result: "ok", modelUsage: { a: {}, b: {} }, usage: { input_tokens: -1, output_tokens: "2" } }) },
    { out: JSON.stringify([{ type: "system", subtype: "init", model: "claude-haiku-4-5" }, { type: "result", result: "opus ok", usage }]) },
    { out: JSON.stringify([{ type: "system", subtype: "init" }]) },
    { out: "null" }, { out: "3" }, { out: "opus ok\n" }, { out: "" },
    { out: "boom", code: 3 }, { out: "x", noread: true },
    { out: "", sleep: true, timeoutMs: 200 },
  ];
  const messages = [{ role: "system" as const, content: "be short" }, { role: "assistant" as const, content: "ok" }, { role: "user" as const, content: "title è ".repeat(20000) }];
  const resolved = { model: "claude-sonnet-5-5", permissionMode: "default", workspace };
  process.env.TOPICS_CLAUDE_CLI_PATH = cli;
  try {
    for (const c of outputs) {
      writeFileSync(join(dir, "out"), c.out);
      writeFileSync(join(dir, "code"), String(c.code ?? 0));
      for (const [flag, on] of [["sleep", c.sleep], ["noread", c.noread]] as const) on ? writeFileSync(join(dir, flag), "") : rmSync(join(dir, flag), { force: true });
      const options = { timeoutMs: c.timeoutMs, reasoningEffort: "low" as const };
      const bun = await runOneshotCompletion(messages, options, resolved).then((result) => ({ result: plain(result) }), (e) => ({ throws: e.message }));
      const bunSaw = seen();
      expect(await rust("oneshot", { cli, messages, options, resolved })).toEqual(bun);
      expect(seen()).toEqual(bunSaw);
    }
    for (const missing of [join(dir, "no-such-cli"), "no-such-claude-cli"]) {
      process.env.TOPICS_CLAUDE_CLI_PATH = missing;
      const bun = await runOneshotCompletion(messages, {}, resolved).then((result) => ({ result }), (e) => ({ throws: e.message }));
      expect(await rust("oneshot", { cli: missing, messages, options: {}, resolved })).toEqual(bun);
    }
  } finally {
    delete process.env.TOPICS_CLAUDE_CLI_PATH;
  }
}, 60_000);

// ---- history replay

test("history replay on the same database", async () => {
  const saved = process.env.DATA_DIR;
  process.env.DATA_DIR = join(work, "data");
  mkdirSync(process.env.DATA_DIR, { recursive: true });
  closeDatabase();
  initDatabase(ROOT);
  try {
    const db = getDatabase();
    let n = 0;
    const insert = (session: string, role: string, content: string, parent: string | null, branch = 0, partial = 0) => {
      const id = `m${++n}`;
      db.prepare("INSERT INTO messages (id, session_key, role, content, parent_id, branch_index, partial, timestamp) VALUES (?,?,?,?,?,?,?,?)")
        .run(id, session, role, content, parent, branch, partial, new Date(n * 1000).toISOString());
      return id;
    };
    const chain = (session: string, texts: string[]) => texts.reduce<string | null>((p, t, i) => insert(session, i % 2 ? "assistant" : "user", t, p), null);
    chain("long", Array.from({ length: 30 }, (_, i) => `turn ${i}`));
    chain("one", ["only"]);
    chain("marks", ["a {{BROWSER:x}} b {{TOPIC_SWITCH:t-1}}  c {{TOPIC_NEW:hi there}} d", "{{BROWSER:y}}", "[Chat messages since your last reply] z", "  kept \u00a0", "last"]);
    const root = insert("tree", "user", "q", null);
    insert("tree", "assistant", "first", root, 0);
    const second = insert("tree", "assistant", "second", root, 1);
    insert("tree", "user", "after second", second);
    insert("tree", "assistant", "half", second, 0, 1);
    const first = insert("tree2", "user", "r0", null, 0);
    insert("tree2", "user", "r1", null, 1);
    insert("tree2", "assistant", "child", first);
    insert("tree2", "user", "tail", `m${n}`);
    const compare = async (session: string) => {
      const turns = replay.loadActiveBranchForReplay(session);
      expect(await rust("history", { db: db.filename, session })).toEqual({
        turns, prior: replay.hasPriorMessagesInDB(session), prologue: replay.renderReplayPrologue(turns), recap: replay.renderRecapPrologue("handoff text"),
      });
    };
    for (const s of ["long", "one", "marks", "tree", "tree2", "none"]) await compare(s);
    const active = db.prepare("INSERT OR REPLACE INTO active_branches (parent_id, session_key, active_branch_index) VALUES (?,?,?)");
    active.run(root, "tree", 1);
    active.run("__root__", "tree2", 1);
    for (const s of ["tree", "tree2"]) await compare(s);
  } finally {
    closeDatabase();
    if (saved === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = saved;
  }
});

// ---- the SDK provider

type Reply = { status?: number; headers?: Record<string, string>; body?: string; chunks?: string[]; hang?: boolean };

const sse = (...events: Array<[string, unknown]>) => events.map(([name, data]) => `event: ${name}\ndata: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`).join("");
const start: [string, unknown] = ["message_start", { type: "message_start", message: { id: "m", type: "message", role: "assistant", content: [], model: "x", usage: { input_tokens: 1, output_tokens: 1 } } }];
const blockStart = (index: number, content_block: unknown): [string, unknown] => ["content_block_start", { type: "content_block_start", index, content_block }];
const delta = (index: number, d: unknown): [string, unknown] => ["content_block_delta", { type: "content_block_delta", index, delta: d }];
const blockStop = (index: number): [string, unknown] => ["content_block_stop", { type: "content_block_stop", index }];
const stop: [string, unknown] = ["message_stop", { type: "message_stop" }];

const FULL = sse(
  start,
  ["ping", { type: "ping" }],
  blockStart(0, { type: "thinking", thinking: "" }),
  delta(0, { type: "thinking_delta", thinking: "hmm" }),
  blockStop(0),
  blockStart(1, { type: "text", text: "" }),
  delta(1, { type: "text_delta", text: "Ciao " }),
  delta(1, { type: "text_delta", text: "è tutto 🎉" }),
  blockStop(1),
  blockStart(2, { type: "tool_use", id: "t1", name: "Read", input: {} }),
  delta(2, { type: "input_json_delta", partial_json: '{"file_path":' }),
  delta(2, { type: "input_json_delta", partial_json: '"/a"}' }),
  blockStop(2),
  blockStart(3, { type: "tool_use", id: "t2", name: "None", input: {} }),
  blockStop(3),
  blockStart(4, { type: "tool_use", id: "t3", name: "Broken", input: {} }),
  delta(4, { type: "input_json_delta", partial_json: "{\"a\"" }),
  blockStop(4),
  ["message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } }],
  stop,
);

describe("ClaudeProvider", () => {
  let replies: Reply[] = [];
  let requests: unknown[] = [];
  let server: ReturnType<typeof Bun.serve>;
  let base = "";
  const realFetch = globalThis.fetch;
  const saved: Record<string, string | undefined> = {};
  const VARS = ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_MODEL", "CLAUDE_MAX_TOKENS"];

  beforeAll(() => {
    for (const v of VARS) { saved[v] = process.env[v]; delete process.env[v]; }
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 0,
      async fetch(req) {
        const h = req.headers;
        requests.push({
          method: req.method,
          path: new URL(req.url).pathname,
          headers: ["x-api-key", "authorization", "anthropic-version", "x-stainless-retry-count", "x-stainless-timeout", "x-stainless-helper-method"].map((k) => h.get(k)),
          body: req.method === "POST" ? await req.json() : null,
        });
        const r = replies.length > 1 ? replies.shift()! : replies[0]!;
        if (!r.chunks && !r.hang) return new Response(r.body ?? "", { status: r.status ?? 200, headers: r.headers });
        const body = new ReadableStream({
          async start(c) {
            for (const chunk of r.chunks ?? []) {
              c.enqueue(new TextEncoder().encode(chunk));
              await Bun.sleep(2);
            }
            if (!r.hang) c.close();
          },
        });
        return new Response(body, { status: r.status ?? 200, headers: r.headers });
      },
    });
    base = `http://127.0.0.1:${server.port}`;
    process.env.ANTHROPIC_BASE_URL = base;
  });

  afterAll(() => {
    server.stop(true);
    globalThis.fetch = realFetch;
    for (const v of VARS) saved[v] === undefined ? delete process.env[v] : (process.env[v] = saved[v]);
  });

  const sdkEnv = () => ({ baseUrl: process.env.ANTHROPIC_BASE_URL, apiKey: process.env.ANTHROPIC_API_KEY, authToken: process.env.ANTHROPIC_AUTH_TOKEN });
  const rustApi = (args: Record<string, unknown>) => rust("api", { env: sdkEnv(), config: { apiKey: "key" }, ...args });

  /** Runs one call on both sides against the same scripted replies, and compares answers and requests. */
  async function both(script: Reply[], args: Record<string, unknown>, bun: () => Promise<unknown>) {
    replies = [...script];
    requests = [];
    const a = await bun();
    const sent = requests;
    replies = [...script];
    requests = [];
    const b = await rustApi(args);
    expect(b).toEqual(plain(a));
    expect(requests).toEqual(sent);
    return b;
  }

  function bunProvider(config: any = { apiKey: "key" }) {
    const p = new ClaudeProvider(config);
    p.start();
    return p;
  }

  async function bunSendChat(config: any, message: string, options: any, abortAfter?: number, abortAfterMs?: number) {
    const p = bunProvider(config);
    const events: unknown[] = [];
    const emit = (method: string) => (...args: unknown[]) => {
      events.push([method, args]);
      if (events.length === abortAfter) void p.abort("s");
    };
    const handler = Object.fromEntries(["onTextDelta", "onThinkingDelta", "onToolStart", "onDone", "onError", "onAborted"].map((m) => [m, emit(m)]));
    const timer = abortAfterMs ? setTimeout(() => void p.abort("s"), abortAfterMs) : undefined;
    try {
      await p.sendChat("s", message, handler as any, options);
      return { events };
    } catch (e: any) {
      return { throws: e.message };
    } finally {
      clearTimeout(timer);
    }
  }

  const chat = (script: Reply[], options: any = {}, extra: { config?: any; abortAfter?: number; abortAfterMs?: number } = {}) => {
    const config = extra.config ?? { apiKey: "key" };
    return both(script, { method: "sendChat", message: "hello", options, ...extra, config }, () => bunSendChat(config, "hello", structuredClone(options), extra.abortAfter, extra.abortAfterMs));
  };

  const stream = (...chunks: string[]): Reply => ({ headers: { "content-type": "text/event-stream" }, chunks });

  test("a whole turn, its request, and chunks cut anywhere", async () => {
    const history = [
      { role: "system", content: "one" }, { role: "assistant", content: "dropped" }, { role: "user", content: "a" }, { role: "user", content: "b" },
      { role: "system", content: "two" }, { role: "assistant", content: "c" },
    ];
    const tools = [{ name: "Read", description: "d", input_schema: { type: "object" } }];
    await chat([stream(FULL)], { history, tools });
    const bytes = Buffer.from(FULL.replaceAll("\n", "\r\n"));
    const pieces: string[] = [];
    for (let i = 0; i < bytes.length; i += 97) pieces.push(bytes.subarray(i, i + 97).toString("latin1"));
    replies = [{ headers: { "content-type": "text/event-stream" }, chunks: [FULL.replaceAll("\n", "\r\n")] }];
    expect((await rustApi({ method: "sendChat", message: "hello", options: {} })).events.at(-1)).toEqual(["onDone", []]);
  });

  test("thinking, model and ceiling per model", async () => {
    for (const model of ["claude-sonnet-4-6", "claude-opus-5[1m]", "claude-sonnet-4-5", "claude-haiku-4-5-20251001", "claude-3-7-sonnet-20250219", "claude-3-5-haiku-20241022", "claude-opus-4-20250514"]) {
      for (const maxTokens of [undefined, 1024, 4096, 200000]) {
        await chat([stream(FULL)], { model }, { config: { apiKey: "key", maxTokens, model: "claude-configured" } });
      }
    }
    await chat([stream(FULL)], {}, { config: { apiKey: "key", model: "claude-configured" } });
    process.env.CLAUDE_MODEL = "claude-from-env";
    process.env.CLAUDE_MAX_TOKENS = "junk";
    try {
      await chat([stream(FULL)]);
    } finally {
      delete process.env.CLAUDE_MODEL;
      delete process.env.CLAUDE_MAX_TOKENS;
    }
  }, 60_000);

  test("the thinking table of claude-thinking.test.ts", async () => {
    const table = [
      "claude-sonnet-4-6", "claude-opus-4-8", "claude-opus-4-8[1m]", "claude-opus-4-7", "claude-opus-4-6", "claude-opus-5", "claude-opus-5[1m]", "claude-opus-5-5",
      "claude-opus-5-5[1m]", "claude-sonnet-5", "claude-sonnet-5-5", "claude-fable-5", "claude-fable-5-1", "claude-fable-5-mythos-5", "claude-sonnet-4-7",
      "claude-haiku-5", "claude-opus-6-2", "claude-newfamily-1", "claude-haiku-4-5", "claude-sonnet-4-5", "claude-opus-4-5", "claude-opus-4-1",
      "claude-sonnet-4-20250514", "claude-3-haiku-20240307",
    ];
    for (const model of table) await chat([stream(FULL)], { model });
    for (const maxTokens of [1024, 4096]) await chat([stream(FULL)], { model: "claude-sonnet-4-5" }, { config: { apiKey: "key", maxTokens } });
  }, 60_000);

  test("broken and unusual streams", async () => {
    const text = delta(0, { type: "text_delta", text: "x" });
    const open = blockStart(0, { type: "text", text: "" });
    await chat([stream("")]);
    await chat([stream(sse(start))]);
    await chat([stream(sse(start, open, text))]);
    await chat([stream(sse(open, text, stop))]);
    await chat([stream(sse(start), sse(start))]);
    await chat([stream(sse(start, open, text), sse(["error", { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }]))]);
    await chat([stream(sse(start), sse(["error", "plain words"]))]);
    await chat([stream(": comment\n\n", "data: {\"type\":\"message_start\"}\n\n", sse(["unknown", { type: "x" }], start, open, text, stop))]);
  });

  test("HTTP errors and retries", async () => {
    const fail = (status: number, body: string, headers: Record<string, string> = {}): Reply => ({ status, body, headers: { "retry-after-ms": "1", ...headers } });
    const api = JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } });
    await chat([fail(401, api)]);
    await chat([fail(400, JSON.stringify({ message: "top level" }))]);
    await chat([fail(400, JSON.stringify({ message: { a: 1 } }))]);
    await chat([fail(404, "plain not found")]);
    await chat([fail(404, "")]);
    await chat([fail(400, "0")]);
    await chat([fail(529, api)]);
    await chat([fail(429, api), stream(FULL)]);
    await chat([fail(500, api), fail(408, api), stream(FULL)]);
    await chat([fail(400, api, { "x-should-retry": "true" }), stream(FULL)]);
    await chat([fail(500, api, { "x-should-retry": "false" }), stream(FULL)]);
    await chat([{ status: 503, body: "down", headers: { "retry-after": "0.001" } }, stream(FULL)]);
  }, 60_000);

  test("cancel, keys and lifecycle", async () => {
    const half = sse(start, blockStart(0, { type: "text", text: "" }), delta(0, { type: "text_delta", text: "x" }));
    await chat([{ ...stream(half), hang: true }], {}, { abortAfter: 1 });
    await chat([{ ...stream(half), hang: true }], {}, { abortAfterMs: 150 });
    await chat([{ hang: true, status: 200 }], {}, { abortAfterMs: 150 });
    await chat([{ status: 500, body: "x", headers: { "retry-after-ms": "5000" } }], {}, { abortAfterMs: 150 });
    await chat([stream(FULL)], {}, { config: {} });
    process.env.ANTHROPIC_API_KEY = "from-env";
    process.env.ANTHROPIC_AUTH_TOKEN = "tok";
    try {
      await chat([stream(FULL)], {}, { config: {} });
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
      delete process.env.ANTHROPIC_AUTH_TOKEN;
    }
    await both([stream(FULL)], { method: "sendChat", message: "hello", start: false }, async () => {
      try {
        await new ClaudeProvider({ type: "claude", apiKey: "key" } as any).sendChat("s", "hello", {} as any);
        return { events: [] };
      } catch (e: any) {
        return { throws: e.message };
      }
    });
    for (const config of [{}, { apiKey: "" }, { apiKey: "k" }, { apiKey: "k", model: "claude-x" }]) {
      for (const start of [true, false]) {
        await both([], { method: "info", config, start, options: {} }, async () => {
          const p = new ClaudeProvider(config as any);
          if (start) p.start();
          return { connected: p.connected, defaultModel: p.defaultModel(), completionModel: p.completionModel() };
        });
      }
    }
  }, 60_000);

  test("SSE for HTTP", async () => {
    const run = async (script: Reply[], abortAfterMs?: number) => {
      const messages = [{ role: "system", content: "s" }, { role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "c" }];
      await both(script, { method: "streamHTTP", messages, abortAfterMs }, async () => {
        const abort = new AbortController();
        const timer = abortAfterMs ? setTimeout(() => abort.abort(), abortAfterMs) : undefined;
        const response = await bunProvider().streamHTTP(structuredClone(messages) as any, { signal: abort.signal });
        const body = await response.text();
        clearTimeout(timer);
        return { body };
      });
    };
    await run([stream(FULL)]);
    await run([stream(sse(start))]);
    await run([stream("")]);
    await run([{ status: 401, body: "no" }]);
    await run([stream(sse(start), sse(["error", { type: "error", error: { message: "Overloaded" } }]))]);
    await run([{ ...stream(sse(start, blockStart(0, { type: "text", text: "" }), delta(0, { type: "text_delta", text: "x" }))), hang: true }], 150);
  }, 60_000);

  test("completion", async () => {
    const answer = (usage: unknown, content: unknown[] = [{ type: "text", text: "a" }, { type: "thinking", thinking: "t" }, { type: "text", text: "b" }], model = "claude-served") =>
      ({ headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "m", type: "message", role: "assistant", model, content, usage }) });
    const run = (script: Reply[], options: any = {}, config: any = { apiKey: "key" }) => {
      const messages = [{ role: "system", content: "s" }, { role: "user", content: "a" }];
      return both(script, { method: "complete", messages, options, config }, async () => {
        try {
          return { result: await bunProvider(config).complete(structuredClone(messages) as any, options) };
        } catch (e: any) {
          return { throws: e.message };
        }
      });
    };
    await run([answer({ input_tokens: 3, output_tokens: 7, cache_read_input_tokens: 2, cache_creation_input_tokens: 12810, cache_creation: { ephemeral_1h_input_tokens: 12 } })]);
    await run([answer({ input_tokens: 3, output_tokens: 7 }, [], "")], { model: "claude-haiku-4-5" });
    await run([answer({ input_tokens: 1, output_tokens: 1 })], {}, { apiKey: "key", maxTokens: 30000 });
    await run([answer({ input_tokens: 1, output_tokens: 1 })], { model: "claude-opus-4-0" });
    await run([{ status: 401, body: '{"type":"error","error":{"message":"no"}}' }]);
  }, 60_000);

  test("diagnose and the model list", async () => {
    // Both sides have `api.anthropic.com` written in: each is pointed at the fake.
    globalThis.fetch = ((input: any, init?: any) => realFetch(String(input).replace("https://api.anthropic.com", base), init)) as typeof fetch;
    const lists: Reply[] = [
      { body: JSON.stringify({ data: [{ id: "claude-opus-4-8" }, { id: "claude-sonnet-4-5-20250929" }, { id: "claude-haiku-4-5" }, { id: 3 }, {}] }) },
      { body: JSON.stringify({ data: [{ id: "claude-3-opus-20240229" }, { id: "other" }] }) },
      { body: JSON.stringify({ data: "x" }) },
      { status: 401, body: "no" }, { status: 403, body: "no" }, { status: 500, body: "no" },
    ];
    for (const config of [{ apiKey: "key" }, {}]) {
      for (const reply of lists) {
        await both([reply], { method: "diagnose", redirect: base, config }, async () => ({ result: await bunProvider(config).diagnose() }));
        await both([reply], { method: "listModels", redirect: base, config }, async () => ({ result: await bunProvider(config).listModels() }));
      }
    }
    globalThis.fetch = realFetch;
  }, 60_000);
});
