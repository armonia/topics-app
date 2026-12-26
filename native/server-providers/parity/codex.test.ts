/**
 * The codex group's pure functions and file readers against `src/codex`, on the
 * same inputs.
 *
 *   cargo build --release --manifest-path native/server-providers/Cargo.toml
 *   bun test ./native/server-providers/parity
 *
 * @covers RUSTSRV-01
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { releaseCodexHoldIfLoginChanged, resetCodexLoginWatch, codexAuthPath, codexLoginIdentity, rememberCodexHoldLogin } from "../../../server/lib/codex-login-watch";
import { discoverCodexSessionId, codexRolloutPath, readSubagentFileChanges } from "../../../server/lib/codex-session";
import { parseCodexRollout } from "../../../server/lib/codex-transcript-import";
import { deriveCodexSessionTitle } from "../../../server/lib/codex-transcript-title";
import { releaseCodexHoldIfUsageFreed } from "../../../server/lib/codex-usage-watch";
import { scanCodexSessions } from "../../../server/lib/external-codex-sessions";
import { clearProviderHold, setProviderHold } from "../../../server/lib/provider-hold";
import { CodexProvider, codexTopicsMcpProfile, extractCodexContext, extractCodexErrorMessage, extractCodexUsage, parseCodexOneShotJsonl, resolveCodexInvocation } from "../../../server/providers/codex";
import { buildCodexArgs, buildCodexForkArgs, buildCodexOneshotArgs, buildCodexResumeArgs } from "../../../server/providers/codex/args";
import { codexContextWindows, codexFallbackModel, codexModelInfo, readCodexConfiguredModel, readCodexModels, readCodexUpgrades } from "../../../server/providers/codex/models";
import { parseCodexUsageLimit } from "../../../server/providers/codex/usage-limit";
import { pushEvent } from "../../../server/providers/codex-test-helpers";
import { bunAnswer, startDriver } from "./harness";

process.env.TZ = "UTC";
const driver = startDriver({ ...process.env, TZ: "UTC" });
const root = mkdtempSync(join(tmpdir(), "parity-codex-"));
afterAll(() => { driver.stop(); rmSync(root, { recursive: true, force: true }); });

async function same(op: string, input: unknown, run: () => unknown) {
  expect({ input, ...(await driver.ask(op, input)) }).toEqual({ input, ...(await bunAnswer(run)) });
}

function file(path: string, body: string, mtimeMs?: number): string {
  const full = join(root, path);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, body);
  if (mtimeMs) utimesSync(full, mtimeMs / 1000, mtimeMs / 1000);
  return full;
}
const jsonl = (...lines: unknown[]) => lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n";

const USAGE_EVENTS: Record<string, unknown>[] = [
  {}, { usage: null }, { usage: { foo: 1 } }, { usage: [1] }, { usage: "x" },
  { usage: { input_tokens: 120, output_tokens: 480, reasoning_tokens: 32, cache_read_input_tokens: 64 } },
  { usage: { input_tokens: 14521, cached_input_tokens: 7552, output_tokens: 27, reasoning_output_tokens: 19, cache_write_input_tokens: 4 } },
  { usage: { prompt_tokens: 10, completion_tokens: 22 } }, { usage: { inputTokens: 10, outputTokens: 22, cacheCreation: 5, cacheRead: 2 } },
  { response: { usage: { input_tokens: 7, output_tokens: 9 } } }, { item: { usage: { prompt_tokens: 3, completion_tokens: 4 } } },
  { usage: { input_tokens: -1, output_tokens: 5 } }, { usage: { input_tokens: "5" } }, { usage: {}, response: { usage: { output_tokens: 1.5 } } },
];

test("usage, context and error message", async () => {
  for (const event of USAGE_EVENTS) await same("codex.extractUsage", event, () => extractCodexUsage(event));
  const last = { input_tokens: 100, output_tokens: 5, cached_input_tokens: 20 };
  for (const event of [{}, { info: { last_token_usage: last, model_context_window: 272000 } }, { token_usage_info: { lastTokenUsage: last, modelContextWindow: 1 } }, { last_token_usage: last }, { info: { total_token_usage: last } }, { info: 3, last_token_usage: last }]) {
    await same("codex.extractContext", event, () => extractCodexContext(event));
  }
  const inner = JSON.stringify({ error: { message: "unauthorized" } });
  for (const event of [
    {}, { error: { message: "rate limited" }, message: "fallback" }, { error: { message: inner } }, { error: { message: JSON.stringify({ message: inner }) } },
    { error: { message: JSON.stringify({ foo: 1, bar: 2 }) } }, { error: { message: { code: 500 } } }, { message: "top-level only" }, { error: "str" },
    { error: { error: "deep" } }, { error: { message: "[1]" } }, { error: { message: "{not json" } }, { error: { message: JSON.stringify({ error: "s" }) } },
    { error: { message: JSON.stringify({ error: { message: "" }, message: "m" }) } }, { error: { message: null }, message: 7 },
  ]) await same("codex.errorMessage", event, () => extractCodexErrorMessage(event));
});

test("one-shot answers", async () => {
  const usage = (i: number, o: number, c: number, w = 0) => ({ type: "turn.completed", usage: { input_tokens: i, output_tokens: o, cached_input_tokens: c, cache_write_input_tokens: w } });
  const said = (text: string) => ({ type: "item.completed", item: { type: "agent_message", text } });
  for (const stdout of [
    "", "plain answer\n", "{not json}\n{\"no\":1}", jsonl(said("first"), said(" last "), usage(10, 2, 4, 9)), jsonl(usage(5, 1, 9), usage(5, 1, 0, 2)),
    jsonl({ type: "turn.failed", error: { message: "boom" } }), jsonl(said("x"), { type: "error", message: "" }), jsonl({ type: "turn.completed" }),
  ]) await same("codex.oneShot", stdout, () => parseCodexOneShotJsonl(stdout));
});

test("invocation, profile and argv", async () => {
  const forks = [null, { parentThreadId: "p", parentRolloutExists: true, parentUnchanged: true }, { parentThreadId: "p", parentRolloutExists: true, parentUnchanged: false }, { parentThreadId: "p", parentRolloutExists: false, parentUnchanged: true }];
  for (const storedThreadId of [null, "", "t"]) for (const rolloutExists of [true, false]) for (const fork of forks) {
    const input = { storedThreadId, rolloutExists, fork };
    await same("codex.invocation", input, () => resolveCodexInvocation(input));
  }
  for (const global of [true, false]) for (const policy of [null, "bridge-only", "x"]) {
    await same("codex.mcpProfile", { global, policy }, () => codexTopicsMcpProfile(global, policy) ?? null);
  }
  const bridge = { command: "/usr/bin/bun", args: ["a \"b\"", "--session-key=topic:1", "è\n"] };
  const options = [
    {}, { model: "" }, { model: "gpt-x", approvalMode: "full-access", bridge, reasoningEffort: "high" }, { approvalMode: "auto", sandbox: "read-only", isolated: true },
    { bridge, reasoningEffort: "" }, { reasoningEffort: "low", isolated: true, model: "m" },
  ];
  for (const opts of options) {
    await same("codex.args", { kind: "exec", opts }, () => buildCodexArgs(opts as never));
    await same("codex.args", { kind: "resume", opts, threadId: "t1" }, () => buildCodexResumeArgs({ ...(opts as object), threadId: "t1" } as never));
    await same("codex.args", { kind: "fork", opts, threadId: "p1" }, () => buildCodexForkArgs({ ...(opts as object), parentThreadId: "p1" } as never));
    await same("codex.args", { kind: "oneshot", opts }, () => buildCodexOneshotArgs(opts as never));
  }
});

test("the model catalog", async () => {
  const rows = [
    null, 4, { slug: " " }, { slug: "hidden", visibility: "hide", upgrade: { model: "gpt-6-a" } },
    { slug: "gpt-6-a", visibility: "list", priority: 2, display_name: "  Six A ", description: "d".repeat(399) + "😀tail", default_reasoning_level: "high", supported_reasoning_levels: [{ effort: "low" }, null, { effort: 3 }], context_window: 272000 },
    { slug: "gpt-6-a", visibility: "list" },
    { slug: "gpt-5-b", visibility: "list", priority: 9, context_window: 0, upgrade: { retirement_at: "2026-12-01", model: "gpt-6-a" } },
    { slug: "codename", visibility: "list", priority: 1, description: 5, display_name: " " },
    { slug: "12", visibility: "list", context_window: "1" },
  ];
  const configs = ["", 'model = "gpt-6-a"\n', "  model='gpt-zz'", '[profile]\nmodel = "x"', '# model = "no"\nmodel = ""\nmodel="y" # c', 'models = "x"'];
  const caches = [JSON.stringify({ models: rows }), "{", "null", JSON.stringify({ models: {} }), JSON.stringify({ models: [] })];
  let i = 0;
  for (const cacheBody of caches) for (const configBody of configs) {
    const cache = file(`m${i}/models_cache.json`, cacheBody);
    const config = file(`m${i++}/config.toml`, configBody);
    await same("codex.models", { cache, config }, () => {
      const models = readCodexModels(cache);
      const configured = readCodexConfiguredModel(config);
      for (const m of models) m.description = m.description.toWellFormed();
      return { models, upgrades: readCodexUpgrades(cache), configured, fallback: codexFallbackModel(configured, models.map((m) => m.slug)), info: codexModelInfo(models), windows: codexContextWindows(models) };
    });
  }
});

test("the usage wall", async () => {
  const nowMs = Date.parse("2026-09-01T00:00:00Z");
  const wall = (when: string) => `You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at ${when}.`;
  for (const message of [
    wall("Sep 15th, 2026 11:30 PM"), wall("September 1st, 2026 12:00 AM"), wall("Oct 3rd 2026, 12:05 PM"), wall("Sep 31st, 2026"), wall("Aug 1st, 2026 1:00 AM"),
    wall("Foo 3, 2027 1:00 AM"), wall("Se 3, 2027"), wall("soon"), "try again at Sep 15th, 2026", "you’ve hit your usage limit try again at dec 2 2027 9:01 am", "",
  ]) await same("codex.usageLimit", { message, nowMs }, () => parseCodexUsageLimit(message, nowMs));
});

test("routing the JSONL events", async () => {
  const item = (type: string, it: Record<string, unknown>) => ({ type, item: it });
  const scripts: Record<string, unknown>[][] = [
    [item("item.completed", { type: "agent_message", text: "Hello" }), item("item.completed", { type: "assistant_message", content: "c" }), item("item.completed", { type: "agent_message", text: "" })],
    [item("item.started", { type: "command_execution", id: "c1", name: "Bash", command: "ls", arguments: { dir: "." } }), item("item.updated", { type: "command_execution", id: "c1", aggregated_output: "f1\n" }), item("item.updated", { type: "command_execution", id: "c1", output: "f2\n" }), item("item.completed", { type: "command_execution", id: "c1" })],
    [item("item.started", { type: "command_execution", id: "c2", command: "pwd", input: "{\"a\":1}" }), item("item.completed", { type: "command_execution", id: "c2", aggregated_output: "12 pass\n", exit_code: 2 }), item("item.started", { type: "tool_call", id: "c3", arguments: "plain" }), item("item.completed", { type: "tool_call", id: "c3", output: { a: 1 }, status: "failed" }), item("item.completed", { type: "tool_call", id: "c4" }), item("item.completed", { type: "tool_call", id: "c5", result: [1, "x"] })],
    [item("item.started", { type: "context_compaction", id: "k" }), item("item.completed", { type: "context_compaction", id: "k" })],
    [
      item("item.started", { type: "mcp_tool_call", id: "m1", server: "topics", tool: "update_task", arguments: { status: "review" } }),
      item("item.updated", { type: "mcp_tool_call", id: "m1", result: { progress: "writing" } }),
      item("item.completed", { type: "mcp_tool_call", id: "m1", status: "completed", error: null, result: { content: [{ type: "text", text: "done" }], isError: false } }),
      item("item.completed", { type: "mcp_tool_call", id: "m2", status: "failed", error: { message: "conflict" } }),
      item("item.completed", { type: "mcp_tool_call", id: "m3", result: { isError: true } }),
      item("item.completed", { type: "mcp_tool_call", id: "m4" }),
      item("item.updated", { type: "mcp_tool_call", id: "m5" }),
    ],
    [
      item("item.started", { type: "file_change", id: "f1", status: "in_progress", changes: [{ path: "a", kind: "add" }, { path: "b", kind: "update" }, { path: "" }, null] }),
      item("item.updated", { type: "file_change", id: "f1", changes: [{ path: "z" }] }),
      item("item.completed", { type: "file_change", id: "f1", status: "completed", changes: [{ path: "a", kind: "add" }, { path: "b", kind: "update" }] }),
      item("item.completed", { type: "file_change", id: "f2", status: "failed", changes: [{ path: "c" }] }),
      item("item.completed", { type: "file_change", id: "f3", status: "in_progress", changes: [{ path: "d", kind: "delete" }] }),
      item("item.completed", { type: "file_change", id: "f4", changes: "no" }),
    ],
    [{ type: "message", message: "m" }, { kind: "agent_message", content: "c" }, { type: "delta", delta: "d" }, { type: "text_delta", text: "t" }],
    [
      { type: "tool_call", id: "cmd-2", name: "Bash", arguments: { cmd: "echo hi" } }, { type: "exec_command_output_delta", command_id: "cmd-2", data: "hi" },
      { type: "command_output_delta", id: "cmd-2", text: "\n" }, { type: "exec_command_output_delta", id: "other", delta: "x" }, { type: "tool_result", id: "cmd-2", output: "hi\n" },
      { type: "function_call", call_id: "f", tool: "t", args: "[1]" }, { type: "function_result", call_id: "f" }, { type: "tool_use", id: "g", arguments: null, args: { a: 1 } }, { type: "tool_result", id: "g", result: { r: 2 } },
    ],
    [{ type: "token_count", info: { last_token_usage: { input_tokens: 10, cached_input_tokens: 2 }, model_context_window: 100 } }, { type: "token_count" }, { type: "token_count", last_token_usage: { output_tokens: 1 } }],
    [{ type: "turn.completed", usage: { input_tokens: 50, output_tokens: 200 } }, { type: "turn.completed" }, { type: "turn.failed", error: { message: "context too long" } }, { type: "error", message: "x" }],
    [{ type: "turn.started" }, { abortNow: true }, { type: "turn.failed", error: { message: "turn interrupted" } }],
    [{ type: "future.unknown", foo: 1 }, { type: "thread.started" }, { type: "thread.started", thread_id: 42 }, { type: "thread.started", thread_id: "abc" }, { nothing: 1 }],
    [item("item.started", { type: "mcp_tool_call", id: "q", server: "topics", tool: "ask_user_question", arguments: { questions: [{ question: "q?", header: "h", options: [{ label: "a" }] }] } })],
  ];
  for (const events of scripts) {
    const input = { events, model: "gpt-m", idPrefix: "p:", fullText: "so far " };
    await same("codex.route", input, () => {
      const provider = new CodexProvider({ type: "codex", model: "gpt-m" });
      const seen: Record<string, unknown>[] = [];
      const push = (type: string, body: object) => seen.push({ type, ...body });
      const handler = {
        onTextDelta: (text: string, fullText: string) => push("textDelta", { text, fullText }),
        onToolStart: (toolCallId: string, name: string, args?: object) => push("toolStart", { toolCallId, name, args }),
        onToolExecStart: (toolCallId: string) => push("toolExecStart", { toolCallId }),
        onToolActivity: (toolCallId: string) => push("toolActivity", { toolCallId }),
        onToolUpdate: (toolCallId: string, partialResult: string) => push("toolUpdate", { toolCallId, partialResult }),
        onToolResult: (toolCallId: string, result: string, isError?: boolean) => push("toolResult", { toolCallId, result, isError }),
        onCompaction: (marker: object) => push("compaction", { marker }),
        onContextSize: (tokens: number, model?: string, windowTokens?: number) => push("contextSize", { tokens, model, windowTokens }),
        onUserInputRequired: (toolCallId: string, toolName: string, schema: object) => push("userInputRequired", { toolCallId, toolName, schema }),
        onError: (error: string) => push("error", { error }),
        onDone() {},
      };
      const sessions = (provider as unknown as { sessionState: Map<string, Record<string, unknown>> }).sessionState;
      sessions.set("s1", { aborted: false, startedAt: 0, runningTools: new Map(), idPrefix: "p:" });
      const surfaced: unknown[] = [];
      for (const event of events) {
        if (event.abortNow) { sessions.get("s1")!.aborted = true; continue; }
        surfaced.push(pushEvent(provider, "s1", event, handler, "so far "));
      }
      return { surfaced, events: seen, usage: sessions.get("s1")!.usage ?? null, threadId: sessions.get("s1")!.threadId ?? null };
    });
  }
});

test("titles and imported transcripts", async () => {
  const user = (message: unknown) => ({ type: "event_msg", payload: { type: "user_message", message } });
  const bodies = [
    "", jsonl(user("<environment_context>"), user("# guide"), user("The following is the Codex agent history x")),
    jsonl(user("first  prompt\n\twith  space"), "nope", user("  second ".repeat(20)), { type: "response_item" }, user(5)),
    jsonl(user("only"), user("<x>")), jsonl(user("x".repeat(79) + "😀y")),
  ];
  for (const [i, body] of bodies.entries()) {
    const path = file(`title-${i}.jsonl`, body);
    await same("codex.title", { path }, () => deriveCodexSessionTitle(path)?.toWellFormed() ?? null);
  }
  await same("codex.title", { path: join(root, "missing") }, () => deriveCodexSessionTitle(join(root, "missing")));

  const item = (payload: unknown, timestamp?: string) => ({ type: "response_item", payload, timestamp });
  const message = (role: string, ...texts: unknown[]) => item({ type: "message", role, content: texts.map((text) => ({ type: "input_text", text })) }, "2026-01-02T03:04:05.000Z");
  const text = jsonl(
    "garbage", "{broken", message("user", "<environment_context>x"), message("user", "hi ", "there "), message("system", "s"), message("assistant", ""),
    item({ type: "message", role: "assistant", content: "plain answer" }),
    item({ type: "function_call", call_id: "c1", name: "shell", arguments: "{\"cmd\":\"ls\"}" }),
    item({ type: "function_call", call_id: "c2", arguments: "nope" }), item({ type: "function_call", call_id: "c3", arguments: [1] }),
    item({ type: "function_call_output", call_id: "c1", output: "out" }), item({ type: "function_call_output", call_id: "c2", output: [{ text: "a" }, { text: "b" }] }),
    item({ type: "function_call_output", call_id: "nope" }), item({ type: "function_call" }), item(null),
  );
  const plain = (messages: Array<Record<string, unknown>>) => {
    const ids = new Map(messages.map((m, i) => [m.id, `id${i}`]));
    return messages.map((m) => ({ ...m, id: ids.get(m.id), parentId: ids.get(m.parentId) ?? m.parentId }));
  };
  for (const parentId of [null, "parent-1"]) {
    const rust = await driver.ask("codex.import", { text, parentId });
    expect(JSON.stringify(plain(rust.ok as never))).toBe(JSON.stringify(plain(JSON.parse(JSON.stringify(parseCodexRollout(text, { parentId }))))));
  }
});

test("rollouts on disk", async () => {
  const sessions = join(root, "disk/sessions");
  const now = Date.now();
  const meta = (id: string, extra: object = {}) => ({ type: "session_meta", payload: { id, cwd: "/w", originator: "codex-tui", ...extra } });
  const put = (day: string, id: string, body: string, mtime = now) => file(`disk/sessions/${day}/rollout-x-${id}.jsonl`, body, mtime);
  const patch = (timestamp: string, changes: unknown, status = "completed", id: unknown = "i1") => ({ timestamp, payload: { type: "item_completed", item: { type: "FileChange", id, status, changes } } });
  put("2026/09/01", "pz-root", jsonl(meta("pz-root", { session_id: "pz-root" })), now - 5000);
  put("2026/09/02", "pz-sub", jsonl(meta("pz-sub", { session_id: "pz-root", thread_source: "subagent" }),
    patch("2020-01-01T00:00:00Z", { "/old": { type: "add" } }), patch("2030-01-01T00:00:00.123Z", { "/b": { type: "add" }, "/a": null }),
    patch("2030-01-01T02:00:00+02:00", ["x"], "completed", 7), patch("2030-01-01T00:00:00Z", { "/failed": {} }, "failed"), patch("nonsense", { "/n": {} }), "\"FileChange\" not json"), now - 1000);
  put("2026/09/02", "pz-exec", jsonl(meta("pz-exec", { originator: "codex_exec" })), now);
  put("2026/09/03", "pz-bad", "{\"type\":\"other\"}\n", now);
  put("2026/09/03", "pz-long", "x".repeat(70_000), now);
  put("2026/09/03", "pz-nl", JSON.stringify(meta("pz-nl", { source: { subagent: false }, originator: "" })), now - 2000);
  put("2025/01/01", "pz-old", jsonl(meta("pz-old")), now);

  for (const input of [{ cwd: "/w", sinceMs: now - 10_000 }, { cwd: "/w", sinceMs: now + 4000 }, { cwd: "/w", sinceMs: now + 60_000 }, { cwd: "/other", sinceMs: 0 }]) {
    await same("codex.discover", { root: sessions, ...input }, () => discoverCodexSessionId({ root: sessions, ...input }));
  }
  await same("codex.discover", { root: join(root, "none"), cwd: "/w", sinceMs: 0 }, () => discoverCodexSessionId({ root: join(root, "none"), cwd: "/w", sinceMs: 0 }));
  for (const id of ["pz-sub", "pz-missing", ""]) await same("codex.rolloutPath", { root: sessions, id }, () => codexRolloutPath(id, sessions));
  for (const input of [{ sessionId: "pz-root", sinceMs: now - 60_000 }, { sessionId: "pz-root", sinceMs: now + 60_000 }, { sessionId: "unknown", sinceMs: 0 }]) {
    await same("codex.subagentChanges", { root: sessions, ...input }, () => readSubagentFileChanges({ root: sessions, ...input }));
  }
});

test("the census of external sessions", async () => {
  const sessionsDir = join(root, "census");
  const now = Date.parse("2026-09-10T12:00:00Z");
  const meta = (payload: object) => ({ type: "session_meta", payload });
  const done = { type: "event_msg", payload: { type: "task_complete" } };
  file("census/2026/09/10/a.jsonl", jsonl(meta({ session_id: "root-a", id: "a", cwd: "/p/app/sub", originator: "codex-tui" }), { type: "turn_context", payload: { cwd: "/p/app/other" } }), now - 1000);
  file("census/2026/09/09/b.jsonl", jsonl(meta({ id: "b", cwd: "/elsewhere" }), done, { type: "response_item" }), now - 2000);
  file("census/2026/09/08/c.jsonl", jsonl(meta({ id: "c" }), { type: "event_msg", payload: { type: "other" } }), now - 20 * 60_000);
  file("census/2026/09/08/old.jsonl", jsonl(meta({ id: "old" })), now - 9 * 3_600_000);
  file("census/2026/09/08/noid.jsonl", jsonl(meta({ cwd: "/p" })), now - 3000);
  file("census/2026/09/08/empty.jsonl", "", now);
  file("census/2026/09/08/notes.txt", "x", now);
  file("census/2026/09/08/big.jsonl", jsonl(meta({ id: "big", cwd: "/p/app", base: "x".repeat(30_000) }), ...Array.from({ length: 500 }, () => ({ type: "response_item", payload: { text: "y".repeat(100) } }))), now - 4000);
  file("census/1/2/3/4/5/deep.jsonl", jsonl(meta({ id: "deep" })), now);
  const candidates = ["/p", "/p/app"];
  for (const extra of [{}, { known: ["root-a"] }, { limit: 2 }, { activeMs: 1500 }, { windowMs: 1500 }]) {
    const input = { sessionsDir, now, candidates, ...extra };
    await same("codex.scan", input, () => scanCodexSessions({ sessionsDir, now, candidatePaths: candidates, projectIdFor: (p) => `id:${p}`, ...extra, knownSessionIds: new Set((extra as { known?: string[] }).known ?? []) }));
  }
});

test("the login and the walls", async () => {
  const jwt = (payload: unknown) => `h.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.s`;
  const logins = [
    "{", "null", "3", "{}", JSON.stringify({ tokens: { account_id: "acc" } }), JSON.stringify({ tokens: { id_token: jwt({ sub: "u1" }) } }),
    JSON.stringify({ tokens: { id_token: "garbage", account_id: 4 } }), JSON.stringify({ tokens: { id_token: jwt(null) } }), JSON.stringify({ OPENAI_API_KEY: "sk-test" }), JSON.stringify({ OPENAI_API_KEY: "" }),
  ];
  for (const [i, body] of logins.entries()) {
    const path = file(`auth-${i}.json`, body);
    await same("codex.loginIdentity", { path }, () => codexLoginIdentity(path));
  }
  await same("codex.loginIdentity", { path: join(root, "nope") }, () => codexLoginIdentity(join(root, "nope")));
  await same("codex.authPath", { env: { CODEX_HOME: "/c" } }, () => { const before = process.env.CODEX_HOME; process.env.CODEX_HOME = "/c"; try { return codexAuthPath(); } finally { if (before === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = before; } });

  const account = (id: string) => JSON.stringify({ tokens: { account_id: id } });
  const steps = [
    { do: "check", write: account("a") }, { do: "check", write: account("a") }, { do: "check" }, { do: "check", write: account("b") },
    { do: "remember", write: account("b") }, { do: "check", write: "{" }, { do: "check", write: account("c") },
  ];
  const bunPath = join(root, "watch-bun.json");
  await same("codex.loginWatch", { path: join(root, "watch-rust.json"), steps }, () => {
    resetCodexLoginWatch();
    clearProviderHold("codex");
    const hold = () => setProviderHold({ untilMs: 1e15, window: "usage_limit", reason: "r", provider: "codex" }, 0);
    hold();
    return steps.map((step) => {
      if (step.write === undefined) rmSync(bunPath, { force: true }); else writeFileSync(bunPath, step.write);
      if (step.do === "remember") { rememberCodexHoldLogin(bunPath); return null; }
      const lifted = releaseCodexHoldIfLoginChanged(1, bunPath);
      return lifted;
    });
  });

  const SET = Date.parse("2026-12-13T18:19:00Z"), NOW = Date.parse("2026-12-18T00:30:00Z"), at = (ms: number) => Math.floor(ms / 1000);
  const reading = (week: number | null, t: number, fiveH?: number, provider = "codex") => ({ provider, account: "a", week: week === null ? null : { pct: week, t: at(t) }, fiveH: fiveH === undefined ? null : { pct: fiveH, t: at(t) } });
  const cases = [
    [reading(7, NOW - 60_000)], [reading(100, NOW - 60_000)], [reading(7, SET - 60_000)], [reading(7, NOW + 60_000)], [], null, [reading(null, NOW)],
    [reading(7, NOW - 60_000, 100)], [reading(7, NOW - 60_000), reading(100, NOW - 5000)], [reading(7, NOW - 60_000), reading(100, SET - 1)], [reading(7, NOW - 60_000, 3, "claude")],
  ];
  for (const window of ["usage_limit", "api-down"] as const) for (const readings of cases) {
    const input = { nowMs: NOW, hold: { window, sinceMs: SET }, readings };
    await same("codex.usageWatch", input, () => {
      clearProviderHold("codex");
      setProviderHold({ untilMs: NOW + 86_400_000, window, reason: "r", provider: "codex" }, SET);
      return releaseCodexHoldIfUsageFreed(NOW, readings as never);
    });
  }
  clearProviderHold("codex");
});
