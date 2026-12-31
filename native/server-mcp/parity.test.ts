/**
 * The Rust slice `mcp` against Bun on the same inputs, errors included. Both
 * sides run for real: the tools call the same scripted HTTP server, and what
 * each one sent and answered must be equal.
 *
 *   cargo build --manifest-path native/server-mcp/Cargo.toml
 *   bun test ./native/server-mcp/parity.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintSessionToken, sessionTokenPath } from "../../server/lib/session-token";
import { parseTranscriptDelta } from "../../server/lib/claude-transcript-import";
import { parseJcodeJournal } from "../../server/lib/jcode-transcript-import";
import { parseLsof, parseSs } from "../../server/lib/listening-ports";
import { ownServerPort, portsInUse } from "../../server/lib/occupied-ports";
import { checkPortOwnership, formatPortWarning } from "../../server/lib/port-project-owner";
import { probePort, verdictMessage } from "../../server/lib/port-squatter";
import { topicsMcpBridgeLaunch } from "../../server/lib/topics-mcp-bridge-argv";
import { readTranscript } from "../../server/lib/transcript-import-run";
import { gatewayNativeTools } from "../../server/mcp/gateway/builtins";
import { McpGateway } from "../../server/mcp/gateway/gateway";
import { createGatewayHttp } from "../../server/mcp/gateway/http";
import { gatewayServerSpec } from "../../server/mcp/gateway/session-spec";
import { callRequestLogin } from "../../server/mcp/browser-pane-tools";
import { loginNoticeInput } from "../../server/mcp/login-notice";
import { hasLeftLogin, looksLikeLogin } from "../../server/mcp/login-wait";
import { filterListedTasks, formatTaskList } from "../../server/mcp/task-list-lines";
import { handleMessage, isToolAllowedForProfile, parseArgs, toolsForProfile, TOOL_HANDLERS } from "../../server/mcp/topics-mcp-server";
import { catalogText } from "./gen-catalog";
import { startDriver } from "./driver";

const root = realpathSync(mkdtempSync(join(tmpdir(), "mcp-parity-")));
const topicsHome = join(root, "topics-home");
const SESSION = "topic:parity one";

interface Reply { status?: number; json?: unknown; text?: string; headers?: Record<string, string> }
interface Seen { method: string; path: string; headers: Record<string, string>; body: unknown }

/** The server both sides talk to: it answers from a script and writes down what it was asked. */
let script: Reply[] = [];
let seen: Seen[] = [];
const KEPT = ["x-daemon-token", "x-topics-session-token", "x-topics-session-key", "x-topics-action-origin", "content-type", "accept"];
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    const raw = await req.text();
    const headers: Record<string, string> = {};
    for (const name of KEPT) {
      const value = req.headers.get(name);
      if (value && !(name === "accept" && value === "*/*")) headers[name] = value;
    }
    seen.push({ method: req.method, path: url.pathname + url.search, headers, body: raw ? JSON.parse(raw) : null });
    const next = script.length > 1 ? script.shift()! : (script[0] ?? { json: {} });
    const body = next.text ?? (next.json === undefined ? "" : JSON.stringify(next.json));
    return new Response(body, { status: next.status ?? 200, headers: next.headers ?? { "content-type": "application/json" } });
  },
});
const baseUrl = `http://127.0.0.1:${server.port}`;

const fakes = {
  scanBrowsers: () => [{ label: "Chrome", profile: "Default", browser: "chrome", authCookies: 3 }],
  phoneTest: (request: unknown) => `phone ${JSON.stringify(request)}`,
  mcpConnect: (name: string) => name === "broken"
    ? { error: "no such command" }
    : { tools: [{ name: "echo", description: "Echo it", inputSchema: { type: "object", properties: { v: { type: "string" } } } }, { name: "bare" }] },
  mcpCall: (_name: string, tool: string, args: { v?: string }) =>
    tool === "echo" ? { content: `echo ${args.v}` } : { error: `no tool ${tool}` },
};
let driver: ReturnType<typeof startDriver>;

beforeAll(() => {
  mkdirSync(topicsHome, { recursive: true });
  writeFileSync(join(topicsHome, "daemon-state.json"), JSON.stringify({ token: "a".repeat(64) }));
  const tokenPath = sessionTokenPath(topicsHome, SESSION);
  mkdirSync(join(tokenPath, ".."), { recursive: true });
  writeFileSync(tokenPath, mintSessionToken(topicsHome, SESSION));
  writeFileSync(join(root, "shot.png"), "x");
  driver = startDriver(fakes);
});

afterAll(() => {
  driver?.stop();
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
});

const bridgeContext = (profile?: string, extra: Record<string, unknown> = {}) =>
  ({ baseUrl, sessionKey: SESSION, topicsHome, profile, callId: "call-1", ...extra });

/** JSON as it crosses a wire: `undefined` keys are gone. */
const wire = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

async function both(message: unknown, replies: Reply[] = [], profile?: string, extra: Record<string, unknown> = {}) {
  script = structuredClone(replies);
  seen = [];
  const notes: unknown[] = [];
  const context = bridgeContext(profile, extra);
  let bunResponse: unknown;
  try {
    bunResponse = await handleMessage(message as never, context, (n) => notes.push(n));
  } catch (err) {
    // What the stdio loop of Bun answers when the handler throws.
    bunResponse = { jsonrpc: "2.0", id: (message as { id?: unknown }).id ?? null, error: { code: -32603, message: "Internal error", data: (err as Error).message } };
  }
  const bun = { response: wire(bunResponse), notifications: wire(notes), requests: seen };
  script = structuredClone(replies);
  seen = [];
  const answer = await driver.ask<{ response: unknown; notifications: unknown[] }>({ op: "mcp", message, ...context });
  const rust = { response: answer.response, notifications: answer.notifications, requests: seen };
  return { bun, rust };
}

interface Case { name: string; tool: string; args?: unknown; replies?: Reply[]; profile?: string; context?: Record<string, unknown> }
const ok = (json: unknown): Reply => ({ json });
const refuse = (status: number, json: unknown): Reply => ({ status, json });

const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const card = (over: Record<string, unknown> = {}) => ({ id: UUID, projectId: "p1", status: "review", text: "  A   card ", deliveryBranch: "topics/x", ...over });
const comments = [{ author: "user", content: "hello" }, { author: "agent:abc", content: "done" }, { author: null, content: null }];
const manyTasks = Array.from({ length: 220 }, (_, i) => ({
  id: `${String(i).padStart(8, "0")}-d9cb-469f-a165-70867728950e`, status: ["done", "todo", "review", "odd"][i % 4], text: `task number ${i} with a title long enough to be clipped somewhere near the end of it ✂`,
  ...(i % 5 === 0 ? { humanAsk: "which one? ".repeat(12) } : {}), ...(i % 7 === 0 ? { blockedBy: { id: UUID, text: "base", status: "todo" } } : {}),
  ...(i % 11 === 0 ? { dispatchDeferredUntil: "2999-01-02T03:04:05.000Z", waitReason: "CI" } : {}), ...(i % 13 === 0 ? { machineId: "node-1", parentTaskId: UUID, projectId: "p9" } : {}),
}));

const CASES: Case[] = [];
const add = (tool: string, list: Array<Omit<Case, "tool" | "name"> & { name?: string }>) =>
  list.forEach((c, i) => CASES.push({ ...c, tool, name: `${tool} ${c.name ?? i}` }));
/** A tool whose only argument is a string: missing, wrong type, a plain answer, a refusal. */
const single = (tool: string, key: string, reply: unknown) => add(tool, [
  { args: {} }, { args: { [key]: 7 } }, { args: { [key]: "a b/c?é" }, replies: [ok(reply)] },
  { args: { [key]: "x" }, replies: [refuse(404, { error: "nothing here", available: ["a", "b"] })] },
  { args: { [key]: "x" }, replies: [ok({ error: "said no" })] },
  { args: { [key]: "x" }, replies: [{ status: 500, text: "boom" }] },
  { args: { [key]: "x" }, replies: [{ status: 502, text: "" }] },
  { args: { [key]: "x" }, replies: [ok({})] },
]);

single("run_script", "script", { processId: "p1", pid: 12 });
single("stop_process", "process_id", {});
single("switch_topic", "topic_id", { toTopicId: "t9" });
single("new_topic", "title", { topicId: "t2" });
single("create_project", "name", { projectPath: "/w/n" });
single("open_project", "ref", { projectPath: "/w/n" });
single("move_session_to_project", "project_path", { paneId: "pane", projectPath: "/w/n" });
single("resolve_tab", "ref", { kind: "chat", state: "open", n: 1.5, list: [], nested: { a: {} } });
single("stop_agent", "agent_id", { branch: "topics/y" });
single("cancel_mail_wait", "wait_id", { cancelled: true });
single("cancel_local_wait", "wait_id", { cancelled: true });
add("wait_for_local", [
  { args: { path: "/tmp/x" } },
  { args: { path: "/tmp/x", contains: "done", expires_in_minutes: 5 }, replies: [ok({ waitId: "w", status: "open", happened: null, expiresAt: "2030-01-01T00:00:00.000Z" })] },
  { args: { pid: 42, expires_at: "2030-01-01" }, replies: [ok({ waitId: "w", status: "matched", happened: "the process has finished" })] },
  { args: { launchd_label: "a", expires_at: "2030-01-01" }, replies: [refuse(400, { error: "launchd has no job", code: "wait_refused" })] },
  { args: { path: "/tmp/x", expires_at: "2030-01-01" }, replies: [ok({})] },
]);
single("withdraw_open_question", "id", {});

add("open_browser_pane", [
  { args: {} },
  { args: { url: "https://example.org", name: " Docs " }, replies: [ok({ url: "https://example.org/", title: "Home", contextId: "c1" })] },
  { args: { url: "u" }, replies: [ok({ visible: false, media: "/tmp/a.png", note: "note", warning: "warn" })] },
  { args: { url: "u" }, replies: [refuse(500, { error: "x" })] },
  { args: { url: "u" }, replies: [ok({ error: "blocked" })] },
]);
add("close_browser_pane", [{ args: { contextId: "c1" }, replies: [ok({ contextId: "c1" })] }, { args: {} }]);
add("browser_focus_tab", [{ args: { contextId: "c1" } }, { args: {}, replies: [refuse(404, { error: "no pane" })] }]);
add("browser_list_tabs", [{ args: {}, replies: [ok({ tabs: [{ contextId: "c", url: "u" }] })] }, { args: {}, replies: [ok({})] }]);
add("import_chrome", [{ args: { domains: ["a.com", 2], profile: "P", dry_run: 1, browser: "chrome" }, replies: [ok({ imported: 3 })] }, { args: {} }]);
add("browser_observe", [{ args: { contextId: "c", x: [1] }, replies: [ok({ refs: [{ ref: "e1", n: 1e21 }] })] }, { args: {}, replies: [refuse(400, { error: "bad" })] }]);
add("browser_navigate", [{ args: { url: "u" } }]);

add("run_command", [
  { args: {} }, { args: { command: "   " } },
  { args: { command: "ls", cwd: "a", wake: false, description: "d", retry_of: " p0 " }, replies: [ok({ processId: "p", wake: false })] },
  { args: { command: "ls" }, replies: [ok({ processId: "p", pid: 4, wake: true })] },
  { args: { command: "ls" }, replies: [ok({ processId: "p", wake: true })], profile: "dispatch" },
  { args: { command: "ls" }, replies: [ok({})] },
]);
add("list_processes", [
  { args: {}, replies: [ok({ scripts: [], portsInUse: [{ port: 3000, command: "node", project: "a/b" }, { port: 4000, command: "py", project: null }] })] },
  { args: {}, replies: [ok({ scripts: [{ status: "running", scriptName: "dev", processId: "p", ports: [1, 2] }, { status: "exited", processId: "q", pid: 3, exitCode: 0, timedOut: true }] })] },
]);
add("read_process_output", [
  { args: {} }, { args: { process_id: "p", offset: 12 }, replies: [ok({ output: "x".repeat(9000), offset: 9012, status: "exited", done: true, exitCode: 1, capStopMinutes: 10 })] },
  { args: { process_id: "p/q" }, replies: [ok({})] },
]);
add("wait_for_process", [
  { args: {} },
  { args: { process_id: "p", until: "ready now", timeout_ms: 5000, offset: 0 }, replies: [ok({ reason: "match", waitedMs: 2500, status: "running", offset: 4 })] },
  { args: { process_id: "p" }, replies: [ok({ reason: "exit", waitedMs: 1499, status: "exited", exitCode: 2, truncatedLines: 3, output: "é😀".repeat(5000) })] },
  { args: { process_id: "p" }, replies: [ok({ reason: "match", status: "exited", exitCode: null })] },
  { args: { process_id: "p" }, replies: [ok({})] },
]);

add("get_goal", [
  { args: {}, replies: [ok({ goal: null, history: [1] })] }, { args: {}, replies: [ok({ goal: null, history: [1, 2] })] }, { args: {}, replies: [ok({})] },
  { args: {}, replies: [ok({ goal: { id: "g", content: "ship", steps: [{ content: "a", status: "completed" }, { content: "b", status: "in_progress" }, { content: "c" }] } })] },
]);
add("close_goal", [{ args: {} }, { args: { status: "achieved", summary: " " } }, { args: { status: "achieved", summary: "s" }, replies: [ok({ goal: { content: "c", status: "achieved" } })] }, { args: { status: "abandoned", summary: "s" } }]);
add("set_goal", [{ args: {} }, { args: { content: " c " }, replies: [ok({ goal: { id: "g", content: "c" } })] }, { args: { content: "c" } }]);
add("update_goal_steps", [
  { args: {} }, { args: { steps: [] } }, { args: { steps: ["a", { content: " b ", status: "completed" }, { content: "c", status: "in_progress" }, null, { content: "" }] } },
  { args: { steps: [{ content: "a", status: "later" }] } }, { args: { steps: [" "] } },
  { args: { steps: ["a"] }, replies: [ok({ goal: { steps: [{ content: "z", status: "completed" }] } })] },
]);
const closed = (phase: string, waits: unknown[] = []) => ok({ state: { phase, waits, handoff: null } });
const PR_WAIT = { kind: "pr", repo: " acme/w ", number: 12, note: " n " };
add("declare_close_state", [
  { args: {} }, { args: { state: "closable" } }, { args: { state: "closable", reason: "r", waits: "x" } }, { args: { state: "closable", reason: "r", waits: [PR_WAIT] } },
  { args: { state: "waiting", reason: "r" } }, { args: { state: "waiting", reason: "r", waits: [] } },
  ...[null, [], { kind: "goal" }, { kind: "pr" }, { kind: "pr", repo: "a/b/c", number: 1 }, { kind: "pr", repo: "a/b", number: 1.5 }, { kind: "pr", repo: "a/b", number: "7" }, { kind: "card" }, { kind: "person", who: " " },
    { kind: "time", at: "soon" }, { kind: "time", at: "2027-13-01" }, { kind: "time", at: "2027-01-01T10:00:00Z" }, { kind: "card", task_id: "c1" }].map((w) => ({ args: { state: "waiting", reason: "r", waits: [w] }, replies: [closed("waiting")] })),
  { args: { state: "waiting", reason: " r ", waits: [PR_WAIT, { kind: "person", who: "Ada" }] }, replies: [closed("working", [{ kind: "pr", repo: "acme/w", prNumber: 12, label: "" }, { kind: "person", label: "Ada" }, { kind: "answer", label: "" }])] },
  { args: { state: "waiting", reason: "r", waits: [PR_WAIT] }, replies: [closed("closable")] },
  { args: { state: "closable", reason: "r" }, replies: [closed("closable")] }, { args: { state: "closable", reason: "r", waits: null }, replies: [closed("working")] },
  { args: { state: "closable", reason: "r" }, replies: [closed("waiting", [{ kind: "goal", label: "Ship" }])] }, { args: { state: "closable", reason: "r" }, replies: [ok({ state: null })] },
  { args: { state: "closable", reason: "r" }, replies: [{ status: 404, json: { error: "no open chat for this id", code: "not_found" } }] },
]);
add("ask_open_question", [
  { args: {} }, { args: { question: "which?" }, replies: [ok({ question: { id: "q1" } })] },
  { args: { question: "which?", class: "money" }, replies: [ok({ question: { id: "q1" } })] },
  { args: { question: "which?", class: "money", short: "s?", yes: "y" }, replies: [ok({ question: { id: "q1" } })] },
  { args: { question: "which screenshot?" } },
  { args: { question: "which screenshot?", images: [] }, replies: [ok({ question: { id: "q1" } })] },
  { args: { question: "see", images: [join(root, "shot.png")], options: [{ label: "a", image: join(root, "shot.png") }] }, replies: [ok({ question: { id: "q2" } })] },
  { args: { question: "see", images: [join(root, "missing.png")] } },
]);

add("list_tasks", [
  { args: {}, replies: [ok({ tasks: [] })] }, { args: { query: "zz" }, replies: [ok({ tasks: [{ id: "1", text: "a" }] })] },
  { args: { status: "todo", scope: "all", query: "NUMBER 1" }, replies: [ok({ tasks: manyTasks })] },
  { args: {}, replies: [ok({ tasks: manyTasks })] },
]);
add("create_task", [
  { args: {} }, { args: { text: "t", auto_merge_intent: "yes" } },
  { args: { text: "t", description: "d", priority: 1, assignee: "a", idempotency_key: "k", parent_task_id: "p", blocked_by_task_id: "b", requires: ["x"], bar: "bar", auto_merge_intent: "no", allow_duplicate: true, wait_reason: "r", wait_minutes: 5 }, replies: [ok({ id: "n", status: "todo" })] },
  { args: { text: "t" }, replies: [ok({ deduped: true })] },
  { args: { text: "t" }, replies: [refuse(409, { error: "duplicate", duplicates: [{ id: "d1", text: "old" }, { id: "d2" }, {}] })] },
]);
add("get_task", [
  { args: {} }, { args: { task_id: "t" }, replies: [ok({})] },
  { args: { task_id: "t" }, replies: [ok({ task: card({ bar: "cargo test", assigned_to: "bot", archived: true }), comments, children: [{ id: "c", text: "step", status: "todo" }] })] },
  { args: { task_id: "t" }, replies: [ok({ task: card(), comments: [] })] }, { args: { task_id: "t" }, replies: [ok({ task: card({ bar: "b", owedAnswers: [{ id: "q", question: "Warm\nor «cool»?", answer: 'Say "è" \n\t\\ 🎨', commentId: "0123456789" }, { id: "r", question: "Size?", answer: "Big", commentId: "" }] }), comments, children: [{ id: "c", text: "step", status: "todo" }] })] },
]);
add("get_global_task", [{ args: {} }, { args: { task_id: "t" }, replies: [ok({ task: card({ assignedTo: "me" }), comments })] }, { args: { task_id: "t" }, replies: [ok({ task: card() })] }]);
add("list_global_tasks", [{ args: {}, replies: [ok({ tasks: [] })] }, { args: { status: "review" }, replies: [ok({ tasks: [card({ parent_task_id: "z" }), { id: "2", status: "todo", text: "b" }] })] }]);
add("create_global_task", [{ args: {} }, { args: { board_id: "b" } }, { args: { board_id: " b ", text: "t", bar: "x", priority: 2, allow_duplicate: true }, replies: [ok({ id: "n" })] }]);
add("comment_global_task", [{ args: {} }, { args: { task_id: "t", content: " " } }, { args: { task_id: "t", content: "c", options: ["a", " ", 2] }, replies: [ok({ id: "m" })] }]);
add("wait_for_condition", [
  { args: {} }, { args: { task_id: "t" } }, { args: { task_id: "t", reason: "r", minutes: 3, until_task_id: " u " }, replies: [ok({ dispatchState: "waiting", dispatchDeferredUntil: "2030-01-01T00:00:00Z" })] },
  { args: { task_id: "t", reason: "r" }, replies: [ok({ dispatchState: "waited_out" })] }, { args: { task_id: "t", reason: "r" }, replies: [ok({ status: "review", dispatchState: null })] }]);
add("wait_for_mail", [
  { args: {} }, { args: { mailbox: "m" } }, { args: { mailbox: "m", from: "f" } },
  { args: { mailbox: "m", from: "f", expires_in_minutes: 5, task_id: "t" }, replies: [ok({ waitId: "w", parked: true })] }, { args: { mailbox: "m", from: "f", expires_in_minutes: 5, task_id: "t" }, replies: [ok({ waitId: "w", status: "cancelled", parked: false })] },
  { args: { mailbox: "m", from: "f", expires_at: "2030-01-01", since: "s" }, replies: [ok({ waitId: "w", status: "matched" })] },
]);
add("wait_for_pr", [
  { args: {} }, { args: { repo: "o/r" } }, { args: { repo: "o/r", number: 3 } }, { args: { repo: "o/r", number: 3, until: "merged" } },
  { args: { repo: "o/r", number: 3, until: "merged", expires_in_minutes: 9 }, replies: [ok({ waitId: "w" })] },
]);
add("read_mail", [{ args: {} }, { args: { mailbox: "m", id: "1" }, replies: [ok({ text: "body" })] }]);
add("search_mail", [{ args: {} }, { args: { mailbox: "m", from: "a", limit: 3 }, replies: [ok({ text: "rows" })] }]);
const search = { title: "Search", branches: [{ area: "API", cards: [{ id: "aaaaaaaa-1", text: "One", status: "done" }, { id: "bbbbbbbb-2", text: "Two", status: "todo" }] }, { area: null, cards: [] }] };
add("big_card", [
  { args: {}, replies: [ok({ bigCards: [] })] }, { args: {}, replies: [ok({ bigCards: [search, search] })] }, { args: { title: " a b " }, replies: [ok({ bigCards: [search] })] },
  { args: { new_title: "x" } }, { args: { branches: [] } }, { args: { title: "Search", branches: [{ area: "API" }] }, replies: [ok({ bigCard: search })] },
  { args: { title: "Search", new_title: "Find" }, replies: [ok({ bigCard: null })] }, { args: { title: 3, new_title: "" }, replies: [ok({})] },
]);
add("hand_card_to_person", [
  { args: {} }, { args: { task_id: "t" } }, { args: { task_id: "t", quote: "  " } }, { args: { task_id: "a b", quote: "mine" }, replies: [ok({})] }, { args: { task_id: "t", quote: "mine", step: "review" }, replies: [ok({})] }, { args: { task_id: "t", quote: "mine", step: 3 }, replies: [ok({})] },
]);
add("label_task", [{ args: {} }, { args: { task_id: "t" } }, { args: { task_id: "t", labels: ["a", " ", 1] }, replies: [ok({ labels: [{ label: "a" }, { label: "b" }] })] }, { args: { task_id: "t", labels: [] } }]);
add("comment_task", [
  { args: {} }, { args: { task_id: "t", content: " " } },
  { args: { task_id: "t", content: "c", mentions: ["a"], for_person: true, media: ["/a.png", "rel.png", 3], options: ["yes", ""] }, replies: [ok({ id: "m", taskTitle: "T" })] },
  { args: { task_id: "t", content: "look at the screenshot", options: ["yes"] } },
  { args: { task_id: "t", content: "plain" } },
  { args: { task_id: "t", content: "send it?", for_person: true, human_ask_short: "s?", human_ask_yes: "y", human_ask_options: ["A", "B"], human_ask_kind: "choice", human_ask_topic: "t" }, replies: [ok({ id: "m" })] },
]);
add("update_task", [
  { args: {} }, { args: { task_id: "t" } },
  { args: { task_id: "t", status: "review", summary: "s", priority: 1, assignee: "a", output_url: "u", text: "x", description: "d", bar: "b", source: "src", previewImage: "/p", human_ask: "q", human_ask_class: "c", human_ask_options: ["A", "B"], human_ask_short: "s?", human_ask_yes: "y", human_ask_kind: "choice", human_ask_topic: "t", blockedByTaskId: "", requires: [] }, replies: [ok({ pending: true }), ok({ status: "review", text: "Title" })] },
  { args: { task_id: "t", summary: "s", priority: 2 } },
  { args: { task_id: "t", status: "done" }, replies: [refuse(403, { error: "people only" })] },
]);
add("update_global_task", [{ args: {} }, { args: { task_id: "t", human_ask: "q", human_ask_class: "c", human_ask_options: ["A", "B"], human_ask_short: "s?", human_ask_kind: "open", bar: "b" }, replies: [ok({ status: "review" })] }, { args: { task_id: "t", status: "todo" }, replies: [ok({ status: "todo" })] }]);
add("review_task", [
  { args: {} }, { args: { task_id: "t" } }, { args: { task_id: "t", decision: "send_back" } }, { args: { task_id: "t", decision: "send_back", reason: "Landa su main" } },
  { args: { task_id: "t", decision: "merge", reason: "good" }, replies: [ok({ task: card() }), ok({ task: card() }), ok({ status: "done" })] },
  { args: { task_id: "t", decision: "merge" }, replies: [ok({ task: card() }), ok({ task: card() }), ok({ landing: { at: 1 } })] },
  { args: { task_id: "t", decision: "merge" }, replies: [refuse(404, { error: "x" }), ok({ task: card() }), ok({ task: card() }), ok({ stage: "ci" })] },
  { args: { task_id: "t", decision: "send_back", reason: "no" }, replies: [ok({ task: card() }), ok({ task: card() }), ok({})] },
  { args: { task_id: "t", decision: "merge" }, replies: [ok({ task: card({ status: "todo" }) }), ok({ task: card({ status: "todo" }) })] },
  { args: { task_id: "t", decision: "merge" }, replies: [ok({}), ok({})] },
]);

add("send_mail", [
  { args: {} }, { args: { to: "a@example.org" } }, { args: { to: "a@example.org", subject: "s" } },
  { args: { to: " a@example.org ", subject: "s", body: "b", cc: " c@example.org ", account: "work", attachments: ["f", " ", 1] }, replies: [ok({ pending: true, hold: "h" }), ok({ account: "work", messageId: "m1", traced: true })] },
  { args: { to: "a", subject: "s", body: "b" }, replies: [ok({ refused: true, reason: "said no" })] },
  { args: { to: "a", subject: "s", body: "b" }, replies: [ok({ unknown: true })] },
  { args: { to: "a", subject: "s", body: "b" }, replies: [refuse(400, { error: "bad address" })] },
  { args: { to: "a", subject: "s", body: "b" }, replies: [{ text: "" }] },
]);
add("google_call", [
  { args: {} }, { args: { service: "drive" } }, { args: { service: "drive", resource: "files" } },
  { args: { service: " drive ", resource: "files", method: "list", subresource: " s ", params: { q: 1 }, body: null }, replies: [ok({ call: "drive.files.list", output: " rows \n" })] },
  { args: { service: "d", resource: "r", method: "get", body: { a: 1 } }, replies: [ok({})] },
]);
add("create_scheduled_job", [
  { args: {} }, { args: { name: "n" } }, { args: { name: "n", command: ["a", 1] } },
  { args: { name: "n", schedule: { kind: "every", minutes: 5 }, command: ["a"], cwd: "/w", stdin: "", timeout_sec: 1.5, project_id: "p", deliver: { to: "owner" } }, replies: [ok({ id: "j", name: "n", enabled: false, schedule: { kind: "every", minutes: 5 }, nextRunAt: null, lastRun: null })] },
  { args: { name: "n", prompt: "do", agent_id: "a", model: "m", timeout_sec: 2 }, replies: [ok({ id: "j", name: "n", enabled: true, schedule: {}, nextRunAt: "soon", lastRun: { status: "ok" } })] },
  { args: { name: "n", prompt: "do" }, replies: [{ text: "" }] },
]);
add("list_scheduled_jobs", [
  { args: {}, replies: [ok({ jobs: [] })] }, { args: { project_id: "p q" }, replies: [ok({ jobs: [{ id: "1", name: "a", enabled: true, schedule: 1 }, { id: "2", shadow: true }] })] },
  { args: {}, replies: [{ text: "" }] },
]);
add("run_scheduled_job", [{ args: {} }, { args: { job_id: "j/1" }, replies: [ok({ id: "r", status: "ok" })] }]);
add("pause_scheduled_job", [{ args: {} }, { args: { job_id: "j" }, replies: [ok({ shadow: true })] }, { args: { job_id: "j" }, replies: [ok({}), ok({ id: "j", name: "n", schedule: {} })] }]);
add("delete_scheduled_job", [{ args: {} }, { args: { job_id: " j " }, replies: [ok({}), ok({})] }]);
add("phone_test", [{ args: {} }, { args: { action: "fly" } }]);

add("spawn_agent", [
  { args: {} }, { args: { prompt: "p" }, replies: [ok({})] },
  { args: { prompt: "p", name: "n", cwd: "/w", model: "opus", agent_type: "scout", effort: "low", runtime: "topics", machine: "local", isolation: "worktree" }, replies: [ok({ agentId: "a1", branch: "b", model: "opus", agentType: "scout", effort: "low", runtime: "topics", notify: "chat" })] },
  { args: { prompt: "p" }, replies: [ok({ agentId: "a1", modelNote: "note", runtimeNote: "why", runtime: "claude-code", cwd: "/c" })] },
  { args: { prompt: "p", run_in_background: false }, replies: [ok({ agentId: "a1" }), ok({ status: "running" }), ok({ status: "done", result: { agentId: "a1", name: "n", turn: 1, model: "sonnet", agentType: null, durationMs: 1200, cwd: "/c", branch: "b", status: "completed", partial: false, text: "answer" } })] },
  { args: { prompt: "p", run_in_background: false }, replies: [ok({ agentId: "a1" }), ok({ status: "released" }), ok({})] },
]);
add("send_to_agent", [
  { args: {} }, { args: { agent_id: "a" } },
  { args: { agent_id: "a", input: "i", raise_cap: true }, replies: [ok({ held: true })] },
  { args: { agent_id: "a", input: "i" }, replies: [ok({ ok: false, dropped: true })] },
  { args: { agent_id: "a", input: "i" }, replies: [ok({ resumed: true, wakes: "topic:other" })] },
  { args: { agent_id: "a", input: "i" }, replies: [ok({ ok: true })] },
]);
add("read_agent", [
  { args: {} }, { args: { agent_id: "a", since: 5 }, replies: [ok({ events: [], nextOffset: 9, source: "transcript" })] },
  { args: { agent_id: "a" }, replies: [ok({ source: "buffer", buffer: "y".repeat(5000) })] },
  { args: { agent_id: "a" }, replies: [ok({ source: "buffer" })] },
  { args: { agent_id: "a" }, replies: [ok({ events: [{ type: "tool_use", name: "Bash", input: { c: 1 } }, { type: "tool_use" }, { text: "hi" }] })] },
]);
add("list_agents", [{ args: {}, replies: [ok({ agents: [] })] }, { args: {}, replies: [ok({ agents: [{ agentId: "a", state: "running", busy: true }, { agentId: "b", name: "n", machine: "m", cwd: "/c", branch: "br", state: "retired" }, { agentId: "c", phase: "waiting" }] })] }]);
add("move_chat", [
  { args: {} }, { args: { topic_id: "t" } }, { args: { topic_id: "t", under: "self", detach: true } },
  { args: { topic_id: "t", under: "self" }, replies: [ok({ topic: { id: "t1", name: "Chat" }, undo: { parent: null } })] },
  { args: { topic_id: "t", under: "u" }, replies: [ok({ changed: false })] },
  { args: { topic_id: "t", project_path: "/p" }, replies: [ok({ undo: { parent: "x", projectPath: null } })] },
  { args: { topic_id: "t", detach: true }, replies: [ok({ undo: { projectPath: "/old" } })] },
]);

const sse = (...frames: string[]): Reply => ({ text: frames.map((f) => `data: ${f}\n\n`).join(""), headers: { "content-type": "text/event-stream" } });
const delta = (t: string) => JSON.stringify({ choices: [{ delta: { content: t } }] });
const target = ok({ topic: { sessionKey: "topic:other", name: "Other" } });
add("send_chat_message", [
  { args: {} }, { args: { topic_id: "t" } }, { args: { topic_id: "t", message: " " } },
  { args: { topic_id: "t", message: "m" }, replies: [refuse(404, { error: "no topic" })] },
  { args: { topic_id: "t", message: "m" }, replies: [ok({ topic: { sessionKey: SESSION } })] },
  { args: { topic_id: "t", message: "m" }, replies: [target, sse(delta(" Hel"), delta("lo "), "[DONE]")] },
  { args: { topic_id: "t", message: "m" }, replies: [target, sse("[DONE]")] },
  { args: { topic_id: "t", message: "m" }, replies: [target, sse(delta("part"), JSON.stringify({ turn: { end: "cancelled", cause: "user" } }), "[DONE]")] },
  { args: { topic_id: "t", message: "m" }, replies: [target, sse(JSON.stringify({ turn: { end: "error" } }), "[DONE]")] },
  { args: { topic_id: "t", message: "m" }, replies: [target, refuse(409, { error: "stream_in_flight" })] },
  { args: { topic_id: "t", message: "m" }, replies: [target, { status: 500, text: "z".repeat(300) }] },
  { args: { topic_id: "t", message: "m" }, replies: [target, refuse(202, { held: true })] },
  { args: { topic_id: "t", message: "m" }, replies: [target, sse(delta("x"))] },
  { args: { topic_id: "t", message: "m" }, replies: [target, sse(JSON.stringify({ turn: { messageId: "m1" } })), ok({ message: { partial: true } }), ok({ sessions: [] }), ok({ message: { content: " final ", endReason: "done" } })] },
  { args: { topic_id: "t", message: "m" }, replies: [target, sse(JSON.stringify({ turn: { messageId: "m1" } })), ok({ message: { content: "c", blocks: [{ kind: "error", text: "it broke. " }] } })] },
  { args: { topic_id: "t", message: "m" }, replies: [target, sse(JSON.stringify({ turn: { messageId: "m1" } })), ok({ message: { content: "c", endReason: "stopped" } })] },
  { args: { topic_id: "t", message: "m" }, replies: [target, sse(JSON.stringify({ turn: { messageId: "m1" } })), ok({ message: { content: "" } })] },
  { args: { topic_id: "t", message: "m" }, replies: [target, sse(JSON.stringify({ turn: { messageId: "m1" } })), ok({}), ok({ sessions: [{ sessionKey: "topic:other", state: "waiting" }] })] },
  { args: { topic_id: "t", message: "m" }, replies: [target, sse(JSON.stringify({ turn: { messageId: "m1" } })), refuse(404, { error: "gone" })] },
]);
add("read_chat_messages", [
  { args: {} },
  { args: { topic_id: "t", limit: 999.5 }, replies: [ok({ topicName: "T", messages: [
    { role: "user", content: "q" },
    { role: "assistant", content: "a".repeat(4100), endReason: "cut-by-restart" },
    { role: "user", content: "again" },
    { role: "assistant", content: "half" },
    { role: "assistant", content: "Turno interrotto da un riavvio del server" },
    { role: "assistant", content: "", blocks: [{ kind: "error", text: "boom" }] },
    { role: "assistant", content: "", partial: true },
    {},
  ] })] },
  { args: { topic_id: "t" }, replies: [ok({})] },
]);

const diskFolder = (path: string, over: Record<string, unknown> = {}) => ({ path, name: path, bytes: 12_340_000_000, reclaimBytes: 1_200_000_000, unreadable: 0, children: [], ...over });
const diskMap = {
  scanner: true, measuredAt: "2026-12-28T07:00:00.000Z",
  volumes: [{
    mount: "/", totalBytes: 994e9, freeBytes: 75e9, usedBytes: 919e9, unmeasuredBytes: 3e9, overcountBytes: 1e8, grownBytes: -2e9, unmeasuredGrownBytes: null, sinceHours: 24,
    uses: [{ use: "apps", bytes: 5e10, partial: true, folders: [diskFolder("/a", { children: [diskFolder("/a/b", { unreadable: 2 })], rest: { count: 7, bytes: 9e8 } }), ...["/b", "/c", "/d", "/e", "/f"].map((p) => diskFolder(p))] }, { use: "files", bytes: null, partial: true, folders: [diskFolder("/shut", { bytes: null, reclaimBytes: null, unreadable: 1 })] }],
  }],
  growth: [{ path: "/a", use: "apps", bytes: 5e8, sinceHours: 24, writer: { project: "p", card: { id: UUID, title: "t" }, chat: { id: "c", name: "n" } } }, { path: "/b", use: "apps", bytes: 2e8, sinceHours: 3, writer: null }],
};
add("disk_usage", [
  { replies: [
    ok({ map: diskMap, peers: [{ name: "node", state: "ok", fetchedAt: "2026-12-28T06:00:00.000Z", map: { scanner: false, measuredAt: null, volumes: [], growth: [] } }, { name: "old", state: "unsupported", fetchedAt: null, map: null }] }),
    ok({ entries: [{ label: "npm", command: "npm cache clean", bytes: 4e9, effect: "redownload" }, { label: "shown", command: null, bytes: 4e9, effect: "none" }] }),
  ] },
  { replies: [ok({}), ok({ entries: [] })] },
]);

const questions = [{ question: "which?", header: "h", options: [{ label: "a" }, { label: "b" }] }];
add("ask_user_question", [
  { args: {} }, { args: { questions: [] } }, { args: { questions: [{ question: "which photo?", options: [] }] } },
  { args: { questions }, replies: [ok({ pending: true }), ok({ answers: { "which?": "a" }, metadata: null })] },
  { args: { questions }, replies: [ok({})] },
  { args: { questions }, replies: [ok({ cancelled: true, reason: "stopped" })] },
  { args: { questions }, replies: [{ text: "" }] },
  { args: { questions }, replies: [refuse(500, { error: "x" }), ok({ answers: {} })] },
]);
add("approval_prompt", [
  { args: {} }, { args: { tool_name: "Bash", input: { command: "ls" }, tool_use_id: "u" }, replies: [ok({ pending: true }), ok({ decision: "allow" })] },
  { args: { tool_name: "Bash", input: { big: "x".repeat(9000) } }, replies: [ok({ decision: "allow_always" })] },
  { args: { tool_name: "Bash" }, replies: [ok({ decision: "deny" })] },
  { args: { tool_name: "Bash" }, replies: [ok({ cancelled: true })] },
  { args: { tool_name: "Bash" }, replies: [{ text: "" }] },
  { args: { tool_name: "Bash" }, replies: [refuse(500, { error: "x" }), ok({ decision: "deny", reason: "r" })] },
]);
add("show_view", [
  { args: { title: "T" }, replies: [ok({ id: "0123456789abcdef", path: "/v/x", spec: { view: "compare", title: "T", options: [{ title: "a" }, { title: "b" }] } })] },
  { args: { view: "table" }, replies: [ok({ id: "i", path: "/v/i", app: { uri: "ui://topics/view/i", html: "<p>", resourceDomains: [] } })] },
  { args: {}, replies: [ok({})] },
  { args: {}, replies: [refuse(400, { error: "title is required" })] },
]);

describe("the tools, Rust against Bun", () => {
  for (const c of CASES) {
    test(c.name, async () => {
      const message = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: c.tool, arguments: c.args, _meta: { progressToken: "p" } } };
      const { bun, rust } = await both(message, c.replies, c.profile, c.context);
      expect(rust).toEqual(bun);
    });
  }

  test("every handler of Bun has a case or is a generic browser endpoint", () => {
    const covered = new Set(CASES.map((c) => c.tool));
    const missing = Object.keys(TOOL_HANDLERS).filter((name) => !covered.has(name) && !name.startsWith("browser_") && name !== "request_login");
    expect(missing).toEqual([]);
  });

  test("request_login: imports a session, waits and reports", async () => {
    const pane = ok({ url: "https://app.example.org/login", contextId: "c1" });
    const flows: Reply[][] = [
      [pane, ok({ imported: 2 }), ok({ url: "https://app.example.org/home", contextId: "c1" })],
      [pane, ok({ imported: 0 }), pane, ok({}), ok({ url: "https://app.example.org/home" }), ok({})],
    ];
    const args = { url: "https://app.example.org/login" };
    for (const replies of flows) {
      script = structuredClone(replies);
      seen = [];
      const text = await callRequestLogin(bridgeContext(), args, fetch, async () => {}, async () => fakes.scanBrowsers() as never);
      const bun = { text, requests: seen.map((r) => ({ path: r.path, body: r.body })) };
      script = structuredClone(replies);
      seen = [];
      const answer = await driver.ask({ op: "mcp", message: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "request_login", arguments: args } }, ...bridgeContext() });
      expect({ text: answer.response.result.content[0].text, requests: seen.map((r) => ({ path: r.path, body: r.body })) }).toEqual(bun);
    }
  }, 30_000);
});

describe("the protocol", () => {
  const messages: Array<[string, unknown, Reply[]?, string?]> = [
    ["initialize", { jsonrpc: "2.0", id: 1, method: "initialize" }],
    ["a notification", { jsonrpc: "2.0", method: "notifications/initialized" }],
    ["no id and no notification", { jsonrpc: "2.0", method: "tools/nothing" }],
    ["unknown method", { jsonrpc: "2.0", id: "a", method: "ping" }],
    ["unknown tool", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "nope" } }],
    ["no tool name", { jsonrpc: "2.0", id: 2, method: "tools/call" }],
    ["excluded tool", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "review_task" } }, [], "dispatch"],
    ["board tool in a chat", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_global_tasks" } }],
    ["plain tool for the orchestrator", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "approval_prompt" } }, [], "global-orchestrator"],
    ["resources/list", { jsonrpc: "2.0", id: 3, method: "resources/list" }, [ok({ views: [{ id: "i", title: "T", view: "table", createdAt: "now" }] })]],
    ["resources/list refused", { jsonrpc: "2.0", id: 3, method: "resources/list" }, [refuse(500, { error: "x" })]],
    ["resources/templates/list", { jsonrpc: "2.0", id: 3, method: "resources/templates/list" }],
    ["resources/read shell", { jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "ui://topics/view" } }],
    ["resources/read bad id", { jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "ui://topics/view/x" } }],
    ["resources/read a view", { jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "ui://topics/view/0123456789abcdef" } }, [ok({ html: "<p>", resourceDomains: ["a.example"] })]],
    ["resources/read gone", { jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "ui://topics/view/0123456789abcdef" } }, [refuse(404, { error: "x" })]],
    ["resources/unknown", { jsonrpc: "2.0", id: 3, method: "resources/subscribe" }],
  ];
  for (const [name, message, replies, profile] of messages) {
    test(name, async () => {
      const { bun, rust } = await both(message, replies, profile);
      expect(rust).toEqual(bun);
    });
  }

  test("nobody listening reads the same", async () => {
    const message = (name: string, args: unknown) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    const dead = { baseUrl: "http://127.0.0.1:1" };
    for (const [name, args] of [["run_script", { script: "s" }], ["list_agents", {}], ["open_browser_pane", { url: "u" }], ["send_chat_message", { topic_id: "t", message: "m" }], ["update_task", { task_id: "t", priority: 1 }]] as const) {
      const { bun, rust } = await both(message(name, args), [], undefined, dead);
      // Bun 1.4.5 prefixes the code to the message; the pinned 1.4.2 does not.
      expect(JSON.stringify(rust.response)).toBe(JSON.stringify(bun.response).replace("ECONNREFUSED: ", ""));
    }
  });

  test("the catalog file is Bun's list as it is today", () => {
    expect(readFileSync(join(import.meta.dir, "src/catalog.json"), "utf8")).toBe(catalogText());
  });

  for (const platform of ["darwin", "linux", "win32"] as const) {
    for (const profile of [undefined, "dispatch", "codex-dispatch", "global-orchestrator", "other"]) {
      test(`tools/list ${profile ?? "chat"} on ${platform}: the same bytes`, async () => {
        const answer = await driver.ask({ op: "mcp", message: { jsonrpc: "2.0", id: 1, method: "tools/list" }, platform, ...bridgeContext(profile) });
        // Rust only, on purpose: a card can wait for several others (`add_blocker_list`).
        for (const tool of answer.response.result.tools) if (/^(create|update)_task$/.test(tool.name)) delete tool.inputSchema.properties.blockedByTaskIds;
        expect(JSON.stringify(answer.response.result.tools)).toBe(JSON.stringify(toolsForProfile(profile, platform)));
      });
    }
  }

  test("who may call what", async () => {
    const names = [...Object.keys(TOOL_HANDLERS), "nope"];
    for (const profile of [undefined, "dispatch", "codex-dispatch", "global-orchestrator"]) {
      for (const name of names) {
        expect([profile, name, await driver.ask({ op: "allowed", profile, name })]).toEqual([profile, name, isToolAllowedForProfile(profile, name)]);
      }
    }
  });

  test("argv", async () => {
    for (const argv of [[], ["--base-url=http://h/"], ["--session-key=k"], ["--base-url=http://h/", "--session-key=k", "--profile=dispatch", "--topics-home=/t", "junk", "--empty="]]) {
      let bun: unknown;
      try { bun = { topicsHome: null, profile: null, ...wire(parseArgs(argv)) }; } catch (e) { bun = { error: (e as Error).message }; }
      expect(await driver.ask({ op: "parseArgs", argv })).toEqual(bun);
    }
  });
});

describe("listening ports", () => {
  const lsof = [
    "COMMAND   PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME",
    "Python  8777 me    3u  IPv4 0x1      0t0  TCP 127.0.0.1:8777 (LISTEN)",
    "Python  8777 me    4u  IPv4 0x2      0t0  TCP 192.168.1.20:8777 (LISTEN)",
    "node     222 me   20u  IPv6 0x2      0t0  TCP *:3000 (LISTEN)",
    "other    333 me    5u  IPv4 0x5      0t0  TCP 0.0.0.0:3000 (LISTEN)",
    "bun      300 me    5u  IPv4 0x8      0t0  TCP 127.0.0.1:5173 (LISTEN)",
    "bun      300 me    6u  IPv6 0x9      0t0  TCP [fe80:1::1]:5173 (LISTEN)",
    "short line",
    "x        abc me    5u  IPv4 0x8      0t0  TCP *:9 (LISTEN)",
  ].join("\n");
  const ss = [
    'LISTEN 0      5          127.0.0.1:8777       0.0.0.0:*    users:(("python3",pid=12345,fd=3))',
    'LISTEN 0      511             [::]:3000          [::]:*    users:(("node",pid=222,fd=21))',
    'LISTEN 0      511            *%lo:4000             *:*     users:(("a",pid=1,fd=2))',
    'LISTEN 0      511         [::1]%lo:4001             *:*    users:(("a",pid=1,fd=2))',
    'LISTEN 0      511  192.168.1.20%lo:4002             *:*    users:(("a",pid=1,fd=2))',
    'LISTEN 0      511    127.0.0.53%lo:53               *:*    users:(("a b",pid=1,fd=2))',
    'LISTEN 0      4096           [::1]:631           [::]:*',
    "",
  ].join("\n");

  test("lsof and ss", async () => {
    expect(await driver.ask({ op: "lsof", text: lsof })).toEqual(parseLsof(lsof));
    expect(await driver.ask({ op: "ss", text: ss })).toEqual(parseSs(ss));
  });

  test("the ports an agent has to avoid", async () => {
    const listeners = [{ port: 80, pid: 1, command: "a", host: "*" }, { port: 5000, pid: 3, command: "c", host: "*" }, { port: 3000, pid: 2, command: "b", host: "*" }, { port: 3333, pid: 4, command: "d", host: "*" }];
    const owners: Record<string, string> = { "2": "/home/x/repo/tree", "3": "C:\\w\\repo" };
    for (const bunPort of [undefined, "3000", "abc", "0", " 5000 "]) {
      const own = ownServerPort({ BUN_PORT: bunPort });
      expect(await driver.ask({ op: "portsInUse", listeners, owners, bunPort })).toEqual({ own, used: portsInUse(listeners, (pid) => owners[String(pid)], own) });
    }
  });

  test("whose dev server answers", async () => {
    const listener = { pid: 9, command: "node" };
    const cases = [
      ["http://localhost:3000", "/w/a", {}], ["http://127.0.0.1:3000/x", "/w/a", { listener, cwd: "/w/b" }],
      ["http://[::1]:3000", "/w/a", { listener, cwd: "/w/a/sub" }], ["http://localhost:3000", "/w/a/sub", { listener, cwd: "/w/a" }],
      ["http://localhost:3000", "/w/ab", { listener, cwd: "/w/a" }], ["http://localhost:3000", null, { listener, cwd: "/w/a" }],
      ["http://localhost:3000", "/w/a", { listener }], ["http://localhost", "/w/a", {}], ["https://example.org:3000", "/w/a", {}], ["not a url", "/w/a", {}],
    ] as const;
    for (const [url, caller, deps] of cases) {
      const found = await checkPortOwnership(url, caller, { findListener: async () => ("listener" in deps ? deps.listener : null), cwdForPid: async () => ("cwd" in deps ? deps.cwd : null) });
      expect(await driver.ask({ op: "ownership", url, caller, deps })).toEqual(found ? formatPortWarning(found) : null);
    }
  });

  test("who answers on our port", async () => {
    const ours = JSON.stringify({ openSessions: 1, workingSessions: 0 });
    const cases: Array<Record<string, { body?: string; error?: string; pid?: number; command?: string }>> = [
      { https: { body: ours } }, { http: { body: ours } }, {}, { https: { error: "no network" } },
      { http: { body: "<html>" }, holder: { pid: 7, command: "darkroom" } }, { http: { body: "{}" }, holder: { pid: 7 } },
      { http: { body: "x" } }, { http: { body: "x" }, holder: { pid: 1 } },
    ];
    for (const deps of cases) {
      const verdict = await probePort(3333, {
        chiedi: async (url) => {
          const r = url.startsWith("https:") ? deps.https : deps.http;
          if (r?.error) throw new Error(r.error);
          return r?.body === undefined ? null : { ok: true, corpo: r.body };
        },
        chiOccupa: () => (deps.holder ? { pid: deps.holder.pid!, comando: deps.holder.command ?? null } : null),
        pidNostro: 1,
      });
      expect(await driver.ask({ op: "probe", port: 3333, deps })).toEqual(verdictMessage(3333, verdict));
    }
  });

  test("how the bridge is launched", async () => {
    for (const exists of [true, false]) {
      const input = { flags: ["--base-url=x"], moduleDir: join(root, "server/lib"), execPath: "/bin/bun" };
      expect(await driver.ask({ op: "bridgeArgv", ...input, exists })).toEqual(topicsMcpBridgeLaunch(input.flags, { ...input, exists: () => exists }));
    }
  });

  test("login pages", async () => {
    const urls = ["https://a.example/login", "https://a.example/LogIn?x=1", "https://login.example.org/", "https://a.example/u/login/", "https://a.example/sessions/new", "https://a.example/blog", "https://a.example/home#x", "about:blank", "", "nope", "https://a.example:8443/auth"];
    for (const url of urls) {
      const start = "https://a.example/home#y";
      expect([url, await driver.ask({ op: "login", url, start })]).toEqual([url, [looksLikeLogin(url), hasLeftLogin(start, url)]]);
      const req = { contextId: "c", url, topicId: url.length % 2 ? "t" : undefined };
      expect(await driver.ask({ op: "notice", ...req })).toEqual(wire(loginNoticeInput(req)));
    }
  });

  test("the list of cards within its budget", async () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    for (const query of ["", "NUMBER 3", "0000000"]) {
      for (const allProjects of [false, true]) {
        expect(await driver.ask({ op: "taskList", tasks: manyTasks, query, allProjects, now })).toBe(formatTaskList(filterListedTasks(manyTasks as never, query), { allProjects, now }));
      }
    }
  });
});

describe("transcripts", () => {
  const line = (v: unknown) => JSON.stringify(v);
  const claude = [
    "not json", "{broken", line({ type: "summary" }), line({ type: "user", isMeta: true, message: { content: "m" } }),
    line({ type: "user", timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: "  hello  " } }),
    line({ type: "assistant", message: { content: [{ type: "thinking", thinking: "a" }, { type: "thinking", thinking: "b" }, { type: "text", text: "sure" }, { type: "tool_use", id: "t1", name: "Bash", input: { c: 1 } }, { type: "tool_use", id: "t2" }] } }),
    line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: [{ text: "out" }, { text: "" }, { text: "more" }] }, { type: "tool_result", tool_use_id: "t2", is_error: true }, { type: "tool_result", tool_use_id: "before", content: "late" }] } }),
    line({ type: "user", origin: { kind: "task-notification" }, message: { content: "n" } }),
    line({ type: "user", message: { content: "<command-name>x" } }), line({ type: "user", message: { content: "[Request interrupted by user]" } }),
    line({ type: "assistant", message: { content: "" } }), line({ type: "assistant", message: { content: "plain" } }),
    '{"type":"user","message":{"content":"cut \\ud83d here"}}',
  ].join("\n");
  const jcode = [
    line({ meta: 1 }), line({ message: { id: "1", role: "user", content: "a", created_at: "2026-01-02T00:00:00Z" } }),
    line({ messages: [{ id: "1", role: "user", content: "again" }, { role: "assistant", content: [{ type: "text", text: "b" }] }, { role: "system", content: "s" }, null] }),
    line({ role: "user", content: "c", timestamp: "t" }),
  ].join("\n");

  /** Ids are random on both sides: named by the order they first appear in. */
  const named = <T>(rows: T): T => {
    const ids = new Map<string, string>();
    return JSON.parse(JSON.stringify(rows).replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => ids.get(id) ?? ids.set(id, `id-${ids.size}`).get(id)!));
  };

  test("Claude: rows and late results", async () => {
    for (const parentId of [undefined, "p0"]) {
      const bun = JSON.stringify(named(parseTranscriptDelta(claude, { parentId })));
      const rust = named(await driver.ask({ op: "claude", text: claude, parentId }));
      expect(JSON.stringify(rust).replace("\ufffd", "\\ud83d")).toBe(bun);
    }
  });

  test("jcode", async () => {
    expect(named(await driver.ask({ op: "jcode", text: jcode }))).toEqual(named(wire(parseJcodeJournal(jcode))));
  });

  test("reading a file: only from the provider's store", async () => {
    const home = join(root, "home");
    const store = join(home, ".claude/projects/p");
    mkdirSync(store, { recursive: true });
    mkdirSync(join(home, ".jcode/sessions"), { recursive: true });
    writeFileSync(join(store, "s1.jsonl"), claude);
    writeFileSync(join(home, ".jcode/sessions/j1.journal.jsonl"), jcode);
    writeFileSync(join(home, "outside.jsonl"), claude);
    const cases = [
      ["claude-code", join(store, "s1.jsonl")], ["jcode", join(home, ".jcode/sessions/j1.journal.jsonl")], ["claude-code", join(home, "outside.jsonl")],
      ["claude-code", join(store, "absent")], ["claude-code", ""], ["nobody", join(store, "s1.jsonl")], ["claude-code", join(home, ".claude/projects")],
    ] as const;
    for (const [provider, file] of cases) {
      for (const sessionKey of [undefined, "k"]) {
        const bun = readTranscript(provider, file, sessionKey, home);
        const rust = await driver.ask({ op: "readTranscript", provider, file, sessionKey, home });
        const rows = (o: unknown) => JSON.stringify(named(o)).replace("\ufffd", "\\ud83d");
        expect(rows(rust)).toBe(rows(wire(bun)));
      }
    }
  });
});

describe("the gateway", () => {
  const bunDir = join(root, "gateway-bun");
  const rustDir = join(root, "gateway-rust");
  const skills = join(root, "skills");
  const distilled = join(root, "distilled");

  beforeAll(() => {
    mkdirSync(join(skills, "alpha-skill/ref"), { recursive: true });
    writeFileSync(join(skills, "alpha-skill/SKILL.md"), "---\nname: alpha\ndescription: |\n  Does the\n  alpha thing.\nlicense: MIT\n---\n# Alpha\n");
    writeFileSync(join(skills, "alpha-skill/ref/a.txt"), "reference");
    writeFileSync(join(skills, "beta.md"), "---\nname: beta\n---\n# Beta\nThe first prose line.\n");
    writeFileSync(join(skills, "Gamma.md"), "---\ndescription: \"quoted\"\n---\n");
    mkdirSync(join(skills, "empty"), { recursive: true });
    writeFileSync(join(skills, "note.txt"), "no");
    for (const [name, body] of [["good", "#!/bin/sh\ncat\n"], ["bad", "#!/bin/sh\necho out; echo err >&2; exit 3\n"], ["slow", "#!/bin/sh\nsleep 5\n"]] as const) {
      mkdirSync(join(distilled, name), { recursive: true });
      writeFileSync(join(distilled, name, "manifest.json"), JSON.stringify({ description: `${name} flow`, ...(name === "slow" ? { timeoutMs: 100 } : {}) }));
      writeFileSync(join(distilled, name, "run"), body);
      chmodSync(join(distilled, name, "run"), 0o755);
    }
    for (const dir of [bunDir, rustDir]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "mcp-gateway.json"), JSON.stringify({
        children: [{ name: "kid", command: "${HOME}/kid", autoMount: false }, { name: "broken", command: "x" }, { name: "elsewhere", command: "y", platforms: ["nowhere"], reason: "other system" }, {}],
        skillsDir: skills, distilledDir: distilled, idleParkMinutes: 1,
      }));
    }
  });

  test("the same conversation over HTTP, and the same file left behind", async () => {
    process.env.APP_DATA_DIR = bunDir;
    const gateway = new McpGateway({
      builtins: [gatewayNativeTools],
      platform: "linux",
      connect: async (name) => {
        const made = fakes.mcpConnect(name) as { error?: string; tools?: unknown[] };
        if (made.error) throw new Error(made.error);
        return {
          listTools: async () => made.tools as never,
          callTool: async (tool: string, args: Record<string, unknown>) => {
            const r = fakes.mcpCall(name, tool, args as never) as { content?: string; error?: string };
            if (r.error) throw new Error(r.error);
            return r as never;
          },
          close: () => {},
        } as never;
      },
    });
    const handle = createGatewayHttp(gateway);
    await driver.ask({ op: "gatewayNew", appData: rustDir, platform: "linux" });
    let bunSession = "";
    let rustSession = "";
    const exchange = async (method: string, session: "none" | "mine" | "wrong", body: string) => {
      const headers = (id: string) => (session === "none" ? {} : { "mcp-session-id": session === "wrong" ? "nobody" : id });
      const res = await handle(new Request("http://x/api/mcp/gateway", { method, headers: headers(bunSession) as Record<string, string>, body: method === "GET" ? undefined : body }));
      const rust = await driver.ask({ op: "gateway", method, session: (headers(rustSession) as Record<string, string>)["mcp-session-id"], body });
      bunSession ||= res.headers.get("mcp-session-id") ?? "";
      rustSession ||= rust.headers["mcp-session-id"] ?? "";
      const text = await res.text();
      expect([body, rust.status, rust.headers["content-type"] ?? null]).toEqual([body, res.status, res.headers.get("content-type")]);
      expect(rust.body ?? "").toBe(text);
    };
    const rpc = (method: string, params?: unknown, id: unknown = 1) => JSON.stringify({ jsonrpc: "2.0", id, method, params });
    const call = (name: string, args?: unknown) => rpc("tools/call", { name, arguments: args });
    await exchange("GET", "none", "");
    await exchange("POST", "none", "{");
    await exchange("POST", "none", "[1]");
    await exchange("POST", "none", rpc("tools/list"));
    await exchange("POST", "none", rpc("initialize"));
    await exchange("POST", "wrong", rpc("tools/list"));
    await exchange("POST", "mine", rpc("ping"));
    await exchange("POST", "mine", JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    await exchange("POST", "mine", rpc("nothing/here"));
    await exchange("POST", "mine", rpc("tools/list"));
    for (const c of [
      call("gateway_list"), call("kid__echo", { v: "1" }), call("kid__bare"), call("broken__echo"), call("nobody__x"), call("elsewhere__echo"),
      call("gateway_list"), call("gateway_mount", {}), call("gateway_mount", { name: "new" }), call("gateway_mount", { name: "new", command: "c", args: ["-a"] }),
      call("gateway_mount", { name: "broken" }), call("gateway_mount", { name: "elsewhere" }), call("gateway_unmount", { name: "kid" }),
      call("gateway_unmount", { name: "new", forget: true }), call("gateway_unmount", { name: "ghost" }),
      call("skills_list"), call("skills_list", { query: "ALPHA" }), call("skills_list", { query: "zzz" }), call("skills_read", { name: "alpha-skill" }),
      call("skills_read", { name: "beta" }), call("skills_read", { name: "empty" }), call("skills_read", { name: 3 }),
      call("skills_file", { name: "alpha-skill", path: "ref/a.txt" }), call("skills_file", { name: "alpha-skill", path: "../beta.md" }),
      call("skills_file", { name: "alpha-skill", path: "ref" }), call("skills_file", { name: "alpha-skill" }),
      call("distilled__good", { a: 1 }), call("distilled__bad"), call("distilled__slow"), call("distilled__none"),
    ]) await exchange("POST", "mine", c);
    await exchange("DELETE", "wrong", "");
    await exchange("DELETE", "mine", "");
    await exchange("POST", "mine", rpc("ping"));
    expect(readFileSync(join(rustDir, "mcp-gateway.json"), "utf8")).toBe(readFileSync(join(bunDir, "mcp-gateway.json"), "utf8"));
    gateway.close();
  }, 30_000);

  test("what a CLI session is given", async () => {
    for (const dir of [bunDir, join(root, "no-gateway")]) {
      process.env.APP_DATA_DIR = dir;
      for (const home of [topicsHome, root]) {
        expect(await driver.ask({ op: "gatewaySpec", baseUrl: "http://h//", appData: dir, topicsHome: home })).toEqual(gatewayServerSpec("http://h//", home));
      }
    }
  });
});
