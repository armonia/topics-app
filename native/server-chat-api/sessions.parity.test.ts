/**
 * @covers RUSTSRV-05
 * The session routes, Rust held to what the code of Bun answered on the same
 * inputs: status, body and every effect asked of the other modules
 * (`sessions.parity.cases.json`; a long answer is kept as a digest).
 *
 *   cargo build --manifest-path native/server-chat-api/Cargo.toml
 *   bun test ./native/server-chat-api/sessions.parity.test.ts
 */
import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createHash } from "node:crypto";
import { recordedCases } from "../recorded";

const DRIVER = process.env.TOPICS_SESSIONS_DRIVER
  ?? join(import.meta.dir, "target/debug", process.platform === "win32" ? "sessions_driver.exe" : "sessions_driver");

function lines(command: string, args: string[]) {
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<(line: string) => void> = [];
  createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.(line));
  return {
    ask: (message: unknown) => new Promise<any>((done) => {
      waiting.push((line) => done(JSON.parse(line)));
      child.stdin!.write(`${JSON.stringify(message)}\n`);
    }),
    stop: () => void child.stdin!.end(),
  };
}

if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --manifest-path native/server-chat-api/Cargo.toml`);
const rust = lines(DRIVER, []);
const root = mkdtempSync(join(tmpdir(), "parity-sessions-"));
afterAll(() => {
  rust.stop();
  rmSync(root, { recursive: true, force: true });
});

/** Fresh ids and clocks differ from run to run: only their shape is compared. */
const masked = (value: unknown) => JSON.stringify(value)
  .replaceAll(root, "{root}")
  .replaceAll(process.cwd(), "{cwd}")
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g, "<uuid>")
  .replace(/\d{4}-\d\d-\d\dT\d\d[:-]\d\d[:-]\d\d[.-]\d{3}Z/g, "<time>")
  .replace(/topic:[0-9a-f]{8}(?![0-9a-f-])/g, "topic:<8>");

const cases = recordedCases(import.meta.path);
/** What a case keeps of an answer: itself, or a digest (keys in order) when it is long. */
function short(text: string): unknown {
  if (text.length <= 600) return JSON.parse(text);
  const sorted = (v: any): any => Array.isArray(v) ? v.map(sorted)
    : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sorted(x)])) : v;
  return { sha256: createHash("sha256").update(JSON.stringify(sorted(JSON.parse(text)))).digest("hex") };
}

/** `effects` in any order only where Bun awaits nothing between them: they are sorted on both sides for `edit`. */
async function same(c: Record<string, unknown>) {
  const r = await rust.ask(c);
  if (c.router === "edit") r.effects?.sort((x: unknown, y: unknown) => masked(x).localeCompare(masked(y)));
  expect(short(masked(r))).toEqual(cases.take(String(c.router ?? c.pure)));
  return r;
}

const call = (router: string, method: string, url: string, r: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  router, method, url, headers: {}, world: { r }, ...extra,
});
const post = (router: string, url: string, body: unknown, r: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  call(router, "POST", url, r, { body: typeof body === "string" ? body : JSON.stringify(body), ...extra });
const by = (values: Record<string, unknown>) => ({ $by: values });

describe("pure functions", () => {
  const topics = [
    null, {},
    { model: "m-1", effort: "high", fastMode: true, autonomyLevel: "ask", mcpPolicy: "bridge-only", contextFiles: [1, 2], worktreeId: "w", provider: "p" },
    { autonomyLevel: "strange", contextFiles: [], model: "" },
    { autonomyLevel: "auto-apply" }, { autonomyLevel: "yolo", fastMode: false },
  ];
  test.each(topics.map((t, i) => [i, t]))("/status %i", async (_, topic) => {
    await same({ pure: "status", args: ["topic:abc", topic, null] });
    await same({ pure: "status", args: ["topic:abc", topic, "fallback"] });
  });
  test("markers, cleanup policy and the full-uuid key", async () => {
    const slow = "\n\n---\n*[⏱ stream lento, il provider è ancora connesso]*";
    for (const [a, b] of [["hello world", "hello"], ["hello", "hello"], ["hi", "hello"], ["", ""], ["è {{X", "è "]]) await same({ pure: "delta", args: [a, b] });
    for (const s of ["x" + slow, slow, "x" + slow + "y", ""]) await same({ pure: "strip", args: [s] });
    for (const m of [true, false]) for (const p of [true, false]) {
      await same({ pure: "consult", args: [m, p] });
      for (const b of ["open", "idle", "unknown", null]) await same({ pure: "live", args: [m, p, b] });
    }
    const id = "0123abcd-0000-4000-8000-000000000000";
    for (const key of ["topic:0123abcd", `topic:${id}`, `TOPIC:${id.toUpperCase()}`, `topic:${id}x`, "other", ""]) {
      await same({ pure: "full_key", args: [key, {}, {}] });
      await same({ pure: "full_key", args: [key, { [`topic:${id}`]: "by-key" }, {}] });
      await same({ pure: "full_key", args: [key, {}, { [id]: "topic:0123abcd" }] });
    }
  });
  test("the indented JSON of the /clear backup", async () => {
    await same({ pure: "pretty", args: [[{ a: 1, b: [], c: {}, d: [1.5, null, true], e: "è\n\"", "2": 1e21 }]] });
    await same({ pure: "pretty", args: [[]] });
  });
});

// ----------------------------------------------------------------- history ---
const dbPath = join(root, "history.db");
{
  const db = new Database(dbPath);
  db.run("CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT, role TEXT, partial INTEGER, blocks, tool_calls, sort_order INTEGER, parent_id TEXT)");
  const insert = db.prepare("INSERT INTO messages (id, session_key, role, partial, blocks, tool_calls, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)");
  insert.run("u1", "s", "user", 0, null, null, 1);
  insert.run("machine", "s", "user", 0, '[{"kind":"goal-nudge"}]', null, 2);
  insert.run("empty", "s", "assistant", 1, "[]", null, 3);
  insert.run("body", "s", "assistant", 1, '[{"kind":"tool"}]', null, 4);
  insert.run("carrier", "t", "assistant", 0, null, null, 1);
  insert.run("second", "t", "assistant", 0, '[{"id":"deep"}]', null, 2);
  insert.run("third", "t", "assistant", 0, null, '[{"id":"legacy"}]', 3);
  db.close();
}

const msg = (id: string, role: string, more: Record<string, unknown> = {}) => ({ id, role, content: `text of ${id}`, timestamp: "t", ...more });
const thread = [
  msg("u1", "user"), msg("a1", "assistant"), msg("machine", "user"),
  msg("empty", "assistant", { content: "  ", partial: true }), msg("body", "assistant", { content: "", partial: true }),
  msg("u2", "user"), msg("tail", "assistant", { partial: true }),
];
const skeleton = thread.map((m: any) => ({ id: m.id, role: m.role, partial: m.partial ?? false, ctxPrefix: false, siblingCount: 1, activeBranchIndex: 0 }));
const historyWorld = (more: Record<string, unknown> = {}) => ({
  load_thread_skeleton: by({ s: skeleton }),
  load_local_messages: by({ s: thread }),
  row: by(Object.fromEntries(thread.map((m) => [m.id, m]))),
  prompt_numbers: { u1: 1, u2: 2 },
  compaction_markers: [{ id: "c" }],
  ...more,
});
const withDb = (c: any) => ({ ...c, world: { ...c.world, db: dbPath } });

describe("history", () => {
  const live = { is_streaming: by({ s: { startedAt: 5, isThinking: true } }), stream_content: by({ s: { content: "live", thinking: "hm" } }), turn_state: by({ s: { state: "open" } }) };
  const queries = ["", "?limit=2", "?limit=0", "?limit=-1", "?limit=abc", "?limit=", "?limit=1e3", "?limit=0x2", "?limit=2.9", "?limit=Infinity", "?limit=2&offset=1", "?offset=99", "?offset=abc", "?before=u2", "?before=unknown", "?before=u2&limit=0", "?limit=2&before=a1"];
  test.each(queries)("GET %s", async (q) => {
    for (const world of [historyWorld(), historyWorld(live), historyWorld({ broker_turn_state: "open" }), historyWorld({ is_global_orchestrator_session: true })]) {
      await same(withDb(call("history", "GET", `/api/history/s${q}`, world)));
    }
  });
  test("POST: the body wins over the query, and odd bodies", async () => {
    for (const body of [{ limit: 2 }, { limit: null }, { limit: true }, { limit: [] }, { limit: {} }, { limit: "3", offset: "1" }, { limit: 0 }, { before: 4 }, "not json", "7", ""]) {
      await same(withDb(post("history", "/api/history/s?limit=1", body, historyWorld())));
    }
  });
  test("the byte budget keeps the tail", async () => {
    const big = thread.map((m) => ({ ...m, content: "é😀".repeat(30_000), partial: false }));
    const world = historyWorld({ load_local_messages: by({ s: big }), load_thread_skeleton: by({ s: skeleton.map((n) => ({ ...n, partial: false })) }), row: by(Object.fromEntries(big.map((m) => [m.id, m]))) });
    const got = await same(withDb(call("history", "GET", "/api/history/s", world)));
    expect(JSON.parse(got.body).messages.length).toBeLessThan(big.length);
  });
  test("an empty chat: provider history, transcript, nothing, and the errors", async () => {
    const dir = join(root, "sessions");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "sessions.json"), JSON.stringify({ old: { sessionId: "abc" }, bad: { sessionId: "" } }));
    writeFileSync(join(dir, "abc.jsonl"), [
      JSON.stringify({ type: "message", timestamp: "t1", message: { role: "user", content: "question" } }),
      "not json", "null",
      JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "a" }, { type: "tool" }, { type: "text" }] } }),
      JSON.stringify({ type: "message", message: { role: "system", content: "no" } }),
      JSON.stringify({ type: "message", message: { role: "user", content: "[Chat messages since your last reply: x" } }),
      JSON.stringify({ type: "other" }),
    ].join("\n"));
    const gateway = { result: { messages: [{ role: "user", content: "hi" }, { role: "assistant", content: [{ type: "text", text: "yo" }] }, { role: "tool", content: "no" }, { role: "user", content: "" }] } };
    for (const world of [
      {}, { provider_history: gateway, load_local_messages: by({ old: [] }) }, { provider_history: { result: { details: gateway.result } } },
      { provider_history: { result: { messages: [] } } }, { provider_history_error: "down" }, { is_global_orchestrator_session: true },
    ]) {
      for (const key of ["old", "bad", "none"]) {
        for (const q of ["", "?limit=1", "?limit=0", "?limit=1&offset=1"]) {
          await same({ ...call("history", "GET", `/api/history/${key}${q}`, world), world: { r: world, db: dbPath, sessions_dir: dir } });
        }
      }
    }
  });
  test("paths that are not the route", async () => {
    for (const url of ["/api/history/", "/api/history", "/api/history/%zz", "/api/history/topic%3Aa"]) {
      await same(withDb(call("history", "GET", url, {})));
    }
    await same(withDb(call("history", "DELETE", "/api/history/s", {})));
  });
  test("tool detail, in the message and in those that follow", async () => {
    const world = {
      get_message_by_id: by({
        carrier: { id: "carrier", blocks: [{ kind: "tool", toolCall: { id: "here", detail: { a: 1 } } }], toolCalls: [{ id: "old", args: [1] }] },
        second: { id: "second", blocks: [{ kind: "tool", toolCall: { id: "deep", args: { x: 1 } } }] },
        third: { id: "third", toolCalls: [{ id: "legacy", detail: "d" }] },
      }),
    };
    for (const [message, tool] of [["carrier", "here"], ["carrier", "old"], ["carrier", "deep"], ["carrier", "legacy"], ["carrier", "none"], ["second", "here"], ["nothing", "here"], ["carrier", "a%20b"]]) {
      await same(withDb(call("tool_detail", "GET", `/api/messages/${message}/tool/${tool}/detail`, world)));
    }
  });
  test("find in a chat", async () => {
    const many = Array.from({ length: 40 }, (_, i) => msg(`m${i}`, "user"));
    const world = { load_local_messages: by({ s: many }) };
    for (const body of [{ sessionKey: "s", query: "x" }, { sessionKey: "s", query: "x", matchCase: true }, { sessionKey: "s", query: "" }, { sessionKey: "s", query: 4 }, { query: "x" }, { sessionKey: "s", query: "x".repeat(501) }, { sessionKey: "s", query: "😀".repeat(250) }, "nope"]) {
      await same(post("find", "/api/history-find", body, world));
    }
  });
});

// -------------------------------------------------------- move, coordinator ---
describe("chat move", () => {
  const world = { move_chat: by({ t: { ok: true, topic: { id: "t" }, undo: null, changed: true }, no: { ok: false, status: 409, error: "cannot", code: "c" } }), client_path_refused: by({ "/secret": true }), has_move_grant: by({ a: true }) };
  test("doors, actors, destinations and refusals", async () => {
    for (const headers of [{}, { "x-agent": "1" }, { "x-human": "1" }] as Record<string, string>[]) {
      for (const body of [{}, { parent: "p" }, { parent: "" }, { parent: null }, { parent: 3 }, { projectPath: "" }, { projectPath: null }, { projectPath: root }, { projectPath: "/nothing/here" }, { projectPath: "/secret" }, { callerSessionKey: "topic:a", parent: "p" }, { callerSessionKey: "" }, "nope", { topicId: "t" }]) {
        for (const url of ["/api/topics/t/move", "/api/topics/no/move", "/api/sessions/topic%253Aa/move-chat"]) {
          await same(post("move", url, body, world, { headers }));
        }
      }
    }
  });
  test("the grant: only a person concedes it", async () => {
    await same(call("move", "GET", "/api/sessions/a/move-grant", world));
    await same(call("move", "GET", "/api/sessions/b/move-grant", world));
    for (const headers of [{}, { "x-agent": "1" }, { "x-verified": "1" }] as Record<string, string>[]) {
      for (const body of [{ granted: true }, { granted: false }, { granted: "yes" }, {}, "x"]) {
        await same(call("move", "PUT", "/api/sessions/a/move-grant", world, { headers, body: JSON.stringify(body) }));
      }
    }
    await same(call("move", "DELETE", "/api/sessions/a/move-grant", world));
  });
});

test("the coordinator is created, repaired or refused", async () => {
  const url = "/api/orchestrator-sessions/global/ensure";
  const old = { id: "c1", provider: "other", systemPrompt: "", icon: "x", archived: true, updatedAt: "old" };
  for (const world of [{ count_topics: 3 }, { existing_coordinator: old }, { ensure_error: "broken" }]) await same(post("orchestrator", url, {}, world));
  await same(post("orchestrator", url, {}, {}, { headers: { "x-guest": "1" } }));
  await same(call("orchestrator", "GET", url, {}));
});

// --------------------------------------------------------- session control ---
test("switch, new, create and open a project from a chat or a terminal", async () => {
  const chat = { id: "t1" };
  const worlds: Record<string, unknown>[] = [
    { topic_by_session_key: chat },
    { terminal_session: { id: "term" } },
    {},
    { topic_by_session_key: chat, bind_fails: true, resolve_project_ref: "/p/x" },
    { topic_by_session_key: chat, project_exists: true, scaffold_error: by({ boom: "disk full" }) },
    { is_global_orchestrator_session: true },
  ];
  const switches = by({ ok: { ok: true, toTopicId: "z" }, arch: { ok: false, code: "archived", message: "archived" }, amb: { ok: false, code: "ambiguous", message: "many" }, gone: { ok: false, code: "missing", message: "no" } });
  const bodies = [{}, { topicId: "ok", title: " T ", name: " my app! ", ref: "x" }, { topicId: "arch", name: "!!!", ref: "/etc" }, { topicId: "amb" }, { topicId: "gone" }, "nope"];
  for (const action of ["switch-topic", "new-topic", "create-project", "open-project"]) {
    for (const world of worlds) {
      for (const body of bodies) {
        await same(post("control", `/api/sessions/topic%3Aa/${action}`, body, { switch_topic: switches, resolve_project_ref: by({ x: "/p/x" }), ...world }));
      }
    }
  }
});

// ------------------------------------------------------------------- abort ---
describe("abort", () => {
  const stream = { messageId: "row", content: "half", thinking: "" };
  const base = {
    topic_by_session_key: { id: "t1" },
    active_stream: by({ k: stream, bare: { content: "", thinking: "th" } }),
    message_parent_id: by({ row: "asked" }),
    end_stream: [{ id: "c1", result: "r", error: "e", endedAt: 4, askEnded: "cancelled" }, { id: "c2" }],
    count_messages: 1,
  };
  const worlds: Record<string, unknown>[] = [
    base,
    { ...base, discarded: "row", count_messages: 5 },
    { ...base, active_stream: null },
    { ...base, active_stream: null, background: { ok: true, background: 1 } },
    { ...base, active_stream: null, stopped_children: 2 },
    { ...base, provider_disconnected: true },
    { ...base, provider_error: "unroutable" },
    { ...base, is_global_orchestrator_session: true },
  ];
  const bodies = [{}, { clearMessages: true }, { cause: "send-now" }, { cause: "stall", clearMessages: true }, { cause: "stall" }];
  test.each(worlds.map((w, i) => [i, w]))("world %i", async (_, world) => {
    for (const key of ["k", "bare"]) for (const body of bodies) await same(post("abort", "/api/chat/abort", { sessionKey: key, ...body }, world, { key }));
  });
  test("without a session", async () => {
    for (const body of [{}, { sessionKey: "" }, "x"]) await same(post("abort", "/api/chat/abort", body, base, { key: "k" }));
  });
});

// ---------------------------------------------------------------- commands ---
describe("commands", () => {
  const topic = { id: "t1", sessionKey: "k", model: "old", effort: "low", provider: "p", projectPath: "/p/x" };
  const base = { topic_by_session_key: by({ k: topic }), topic_by_id: by({ t1: topic }), default_model: "def", workspace_projects: Array.from({ length: 23 }, (_, i) => `/p/${i}`), resolve_project_ref: by({ x: "/p/x" }) };
  const run = (body: unknown, more: Record<string, unknown> = {}) => same(post("commands", "/api/command", body, { ...base, ...more }));
  test("status, model, effort, reasoning and the refusals", async () => {
    for (const body of [
      {}, { command: "status" }, { sessionKey: "k" }, { command: "status", sessionKey: "k" }, { command: "status", sessionKey: "nobody" },
      { command: "model", sessionKey: "k" }, { command: "model", sessionKey: "k", args: { model: " new " } }, { command: "model", sessionKey: "k", args: { model: "   " } }, { command: "model", sessionKey: "k", args: { model: "old" } }, { command: "model", sessionKey: "no", args: { model: "m" } },
      { command: "effort", sessionKey: "k", args: { level: " HIGH " } }, { command: "effort", sessionKey: "k", args: { effort: "low" } }, { command: "effort", sessionKey: "k", args: { level: "huge" } }, { command: "effort", sessionKey: "no", args: { level: "max" } },
      { command: "reasoning", sessionKey: "k" }, { command: "reasoning", sessionKey: "no" }, { command: "dance", sessionKey: "k" },
    ]) await run(body, { refresh: { pendingRestart: true } });
    await run({ command: "status", sessionKey: "k" }, { is_global_orchestrator_session: true });
  });
  test("compact", async () => {
    const stored = { id: "m", afterMessageId: "a", trigger: "manual", preTokens: 10, postTokens: null, createdAt: 3 };
    for (const c of [null, { compacted: false, reason: "busy" }, { compacted: false, reason: "small" }, { compacted: true, before: 10, after: 4 }]) {
      await run({ command: "compact", sessionKey: "k" }, { compact_now: c, stored_marker: stored, load_local_messages: by({ k: [{ id: "a" }] }) });
    }
  });
  test("project create, open, info", async () => {
    for (const args of [{ sub: "create" }, { sub: "create", value: "!!" }, { sub: "create", value: " my app " }, { sub: "create", value: "boom" }, { sub: "open" }, { sub: "open", value: "x" }, { sub: "open", value: "nothing" }, {}, { sub: "other" }]) {
      await run({ command: "project", sessionKey: "k", args }, { scaffold_error: by({ boom: "disk full" }) });
      await run({ command: "project", sessionKey: "k", args }, { project_exists: true });
    }
    await run({ command: "project", sessionKey: "k" }, { is_global_orchestrator_topic: true });
    await run({ command: "project", sessionKey: "no" });
  });
  test("clear backs up, empties and tells the provider", async () => {
    const dir = join(root, "rust-clear");
    const messages = [{ id: "a", content: "è" }];
    for (const clear_action of ["reset", "in-band", "none"]) {
      const c = post("commands", "/api/command", { command: "clear", sessionKey: "topic:é😀" }, { load_local_messages: by({ "topic:é😀": messages }), clear_action });
      const r = await rust.ask({ ...c, world: { ...c.world, base_dir: dir } });
      expect(short(masked(r))).toEqual(cases.take("clear"));
    }
    const files = readdirSync(join(dir, "backups")).map((f) => [masked(f), readFileSync(join(dir, "backups", f), "utf8")]).sort();
    expect(files.length).toBeGreaterThan(0);
    expect(files[0]).toEqual(cases.take("clear backup"));
  });
  test("processes, live work, project id and open-project", async () => {
    const world = { ...base, command_processes: by({ t1: [{ id: "cmd" }] }), list_sessions: by({ t1: { result: { sessions: [{ id: "sub" }] } } }), list_sessions_error: by({ t2: "down" }), live_children: [{ id: 1 }], project_id: by({ t1: "proj" }) };
    for (const url of ["/api/processes", "/api/processes?topicId=", "/api/processes?topicId=t1", "/api/processes?topicId=t2", "/api/processes?topicId=t3", "/api/live-work", "/api/topics/t1/live-work", "/api/topics/nope/live-work", "/api/topics/t1/project-id", "/api/topics/nope/project-id"]) {
      await same(call("commands", "GET", url, world));
    }
    await same(call("commands", "GET", "/api/processes?topicId=t1", { is_global_orchestrator_topic: true }));
    await same(call("commands", "GET", "/api/topics/t1/project-id", { is_global_orchestrator_topic: true }));
    for (const body of [{ path: root }, { path: `${root}/x/..` }, { path: `${root}/` }, { path: "." }, { path: "/nothing/here" }, { path: dbPath }, { path: "" }, { path: 4 }, {}, "null", "", "{bad"]) {
      const c = post("commands", "/api/open-project", body);
      if (body === "{bad") {
        // Only the status is compared: the text is the parser's own.
        const r = await rust.ask(c);
        expect(r.status).toBe(cases.take("open-project bad body"));
      } else await same(c);
    }
  });
});

// -------------------------------------------------------------------- fork ---
describe("fork", () => {
  const parent = { id: "p", name: "Parent chat", sessionKey: "topic:p", color: "#1", icon: "i", model: "m", projectPath: "/p", fastMode: false };
  const thread = [{ id: "u", role: "user", content: "q" }, { id: "a", role: "assistant", content: "answer" }, { id: "u2", role: "user", content: "more" }];
  const branch = by(new Proxy({}, {}) as Record<string, unknown>);
  void branch;
  const base = {
    topic_by_id: by({ p: parent, "side-question-x": { id: "side-question-x", sessionKey: "topic:x" } }),
    load_active_thread: by({ "topic:p": thread }),
    fork_mode: by({ topics: "db-history", claude: "claude-cli", codex: "codex-cli" }),
    count_topics: 4,
  };
  const claude = { ...base, provider: "claude", fork_point: by({ "topic:p": { ref: "sess", at: "u-1", text: "answer" } }) };
  const worlds: Record<string, unknown>[] = [
    base, claude, { ...claude, fork_blocker: "compacted" }, { ...claude, fork_point: null }, { ...base, provider: "codex", fork_point: { ref: "th", at: "10" } },
    { ...base, provider: "other" }, { ...base, provider_error: "not connected" }, { ...base, load_active_thread: [thread[0]] },
    { ...base, is_streaming: true }, { ...claude, is_streaming: true }, { ...base, limited_tools: true }, { ...base, is_global_orchestrator_session: true }, {},
  ];
  const bodies = [{}, { name: "  Named  " }, { tools: ["read"] }, { tools: [] }, { tools: "x" }, "nope"];
  test.each(worlds.map((w, i) => [i, w]))("world %i", async (_, world) => {
    for (const url of ["/api/topics/p/fork", "/api/topics/p/side-question", "/api/topics/nobody/fork"]) {
      for (const body of bodies) await same(post("fork", url, body, world));
    }
  });
  test("deleting a side question", async () => {
    for (const id of ["p", "side-question-x", "side-question-gone"]) {
      for (const error of [null, "side question is still running", "not a Claude side question", "boom"]) {
        await same(call("fork", "DELETE", `/api/topics/${id}/side-question`, { ...base, delete_side_error: error }));
      }
    }
  });
});

// -------------------------------------------------------------------- edit ---
describe("edit and regenerate", () => {
  const messages = {
    u: { id: "u", role: "user", content: "q", parentId: "root" },
    top: { id: "top", role: "user", content: "first" },
    a: { id: "a", role: "assistant", content: "old", parentId: "u", toolCalls: [{ id: "c" }] },
    orphan: { id: "orphan", role: "assistant", content: "x" },
    lost: { id: "lost", role: "assistant", content: "x", parentId: "gone" },
  };
  const base = {
    get_message_by_id: by(messages),
    message_session_key: by({ u: "k", top: "k", a: "k", orphan: "k", lost: "k" }),
    topic_by_session_key: { id: "t1" },
    load_active_thread: [{ id: "u", role: "user", content: "q" }, { id: "a", role: "assistant", content: "old" }],
    complete: "é".repeat(60) + "😀".repeat(40),
  };
  const worlds: Record<string, unknown>[] = [
    base, { ...base, topic_by_session_key: null }, { ...base, complete_error: "offline" },
    { ...base, has_stream_http: true }, { ...base, has_stream_http: true, stream_refused: { status: 429, text: '{"slow":1}' } },
    { ...base, has_stream_http: true, stream_error: "abort" }, { ...base, has_stream_http: true, stream_error: "reset" },
    { ...base, subagent: { id: "s", runtime: "topics" } }, { ...base, subagent: { id: "s", runtime: "topics" }, adopted: true },
    { ...base, is_global_orchestrator_session: true }, { ...base, is_streaming: true }, { ...base, turn_open: true }, { ...base, message_session_key: null },
  ];
  test.each(worlds.map((w, i) => [i, w]))("world %i", async (_, world) => {
    for (const id of ["u", "top", "a", "orphan", "lost", "nothing"]) {
      for (const action of ["edit", "regenerate"]) {
        for (const body of action === "edit" ? [{ content: "new" }, {}] : [{}]) {
          await same(post("edit", `/api/messages/${id}/${action}`, body, world, { id }));
        }
      }
    }
  });
});
