/**
 * The Rust topics routes held to what Bun's own code answered on the same
 * inputs: the same topics, the same request, then status, body, rows saved and
 * frames sent (`topics.parity.cases.json`).
 *
 *   cargo build --release --manifest-path native/server-chat-api/Cargo.toml
 *   bun test ./native/server-chat-api/topics.parity.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { schemaOf } from "../chat-schema";
import { recordedCases } from "../recorded";

const DRIVER = process.env.TOPICS_DRIVER ?? join(import.meta.dir, "target/release", process.platform === "win32" ? "topics_driver.exe" : "topics_driver");
const NOW = 1_767_323_045_000;

const root = realpathSync(mkdtempSync(join(tmpdir(), "topics-parity-")));
const appData = join(root, "app");
const workspace = join(appData, "workspace");
const cases = recordedCases(import.meta.path, { root });

let child: ReturnType<typeof spawn>;
const waiting: Array<(line: string) => void> = [];
const rust = (message: unknown) => new Promise<any>((done) => {
  waiting.push((line) => done(JSON.parse(line)));
  child.stdin!.write(`${JSON.stringify(message)}\n`);
});

beforeAll(() => {
  for (const [name, marker] of [["alpha", "package.json"], ["beta", "README.md"], ["husk", ""], [".hidden", "package.json"], ["node_modules", "package.json"]]) {
    mkdirSync(join(workspace, name), { recursive: true });
    if (marker) writeFileSync(join(workspace, name, marker), "");
  }
  writeFileSync(join(workspace, "a-file"), "");
  child = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "inherit"] });
  createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.(line));
});

afterAll(() => {
  child?.stdin?.end();
  rmSync(root, { recursive: true, force: true });
});

const SCHEMA = [
  "CREATE TABLE topics (id TEXT PRIMARY KEY, parent_id TEXT, project_path TEXT, archived INTEGER, updated_at TEXT, sort_order INTEGER)",
  "CREATE TABLE claude_code_sessions (session_key TEXT PRIMARY KEY, claude_session_id TEXT, created_at TEXT, updated_at TEXT, jsonl_path TEXT, import_offset INTEGER)",
  "CREATE TABLE tasks (assigned_topic_id TEXT)",
  "CREATE TABLE ui_state (key TEXT PRIMARY KEY, value TEXT, payload_version INTEGER, server_seq INTEGER, updated_at TEXT)",
  ...schemaOf("messages", "chat_deletion_watch", "chat_deletion_touched"),
];

const topic = (id: string, more: object = {}) => ({
  id, name: `Chat ${id}`, slug: `chat-${id}`, parentId: null, links: [] as string[], sessionKey: `topic:${id}`,
  color: "#111111", icon: "MessageSquare", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  archived: false, systemPrompt: "", autonomyLevel: "auto-apply", ...more,
});

interface Scenario { topics?: Record<string, object>; sql?: string[]; messages?: Record<string, object[]>; worktrees?: Record<string, object> }

interface Asked { method: string; path: string; body?: string; headers?: Record<string, string> }

/** The unread counters the routes read, as Bun's side had them. */
const UNREAD = { a: { lastReadAt: "2026-01-01T00:00:00.000Z", unreadCount: 2 } };

/** Frames about the unread counters and attention come from modules of other owners. */
const ours = (effects: any[]) => effects.filter((e) => e.save || (e.broadcast && !/^(unread|attention|notification|ui-state)/.test(e.broadcast.type)));
const settled = (v: unknown) => JSON.parse(JSON.stringify(v ?? null)
  .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, "<time>")
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
  .replace(/topic:[0-9a-f]{8}/g, "topic:<8>"));

async function compare(router: "update" | "topics", scenario: Scenario, asked: Asked) {
  const url = new URL(`http://parity${asked.path}`);
  const reply = await rust({
    op: "route", sql: [...SCHEMA, ...(scenario.sql ?? [])],
    // No project and no setting names a policy: every chat follows Bun's default.
    state: { ...scenario, appData, cwd: process.cwd(), unread: UNREAD, refusedPaths: [], policies: { "": "review", "/nowhere/p": "review" } },
    request: { method: asked.method, path: url.pathname, query: [...url.searchParams], headers: Object.entries(asked.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]), body: asked.body ?? "" },
  });
  expect(reply.sqlError).toBeUndefined();
  return { bun: cases.take(`${router} ${asked.method} ${asked.path}`), rust: { answer: settled(reply.answer), effects: settled(ours(reply.effects)) } };
}

describe("PATCH and DELETE /api/topics/:id", () => {
  const scenario: Scenario = {
    topics: { a: topic("a"), b: topic("b", { parentId: "a" }), limited: topic("limited", { tools: ["read"], provider: "topics" }) },
    sql: ["INSERT INTO topics (id, parent_id) VALUES ('a', NULL), ('b', 'a')", "INSERT INTO tasks VALUES ('b')"],
    worktrees: { w1: { id: "w1", absPath: "/nowhere/w1" } },
  };
  const patches: Array<[string, string, string?, Record<string, string>?]> = [
    ["no body", "a", ""], ["not json", "a", "{"], ["false body", "a", "false"], ["unknown topic", "zz", "{}"],
    ["empty object", "a", "{}"], ["name and color", "a", '{"name":"Hello, World!","color":"#222222","icon":"X"}'],
    ["a number as name", "a", '{"name":7}'], ["own parent", "a", '{"parentId":"a"}'], ["cycle", "a", '{"parentId":"b"}'],
    ["parent cleared", "b", '{"parentId":""}'], ["archived flag", "a", '{"archived":true}'],
    ["limited provider", "limited", '{"provider":"codex"}'], ["limited routing", "limited", '{"topicsRouting":false}'],
    ["board agent model", "b", '{"model":"m"}'], ["board agent model from the interface", "b", '{"model":"m"}', { "X-Topics-Action-Origin": "interface" }],
    ["unknown autonomy", "a", '{"autonomyLevel":"auto"}'], ["tighter autonomy", "a", '{"autonomyLevel":"ask"}'],
    ["provider and model", "a", '{"provider":"codex","model":""}'], ["routing", "a", '{"topicsRouting":1}'],
    ["bad effort", "a", '{"effort":"huge"}'], ["effort", "a", '{"effort":" MAX "}'], ["default effort", "a", '{"effort":"default"}'],
    ["fast, muted, listed", "a", '{"fastMode":"false","muted":true,"listed":null}'],
    ["unknown worktree", "a", '{"worktreeId":"w9"}'], ["worktree", "a", '{"worktreeId":"w1"}'], ["worktree cleared", "a", '{"worktreeId":null}'],
    ["initial message", "a", '{"initialMessage":"  a\\u0002b  "}'], ["long initial message", "a", `{"initialMessage":"${"x".repeat(8001)}"}`],
    ["lists", "a", '{"contextFiles":["f"],"pinnedMessages":["m"],"disabledContextSources":["x"],"systemPrompt":"p"}'],
  ];
  for (const [name, id, body, headers] of patches) {
    test(name, async () => {
      const got = await compare("update", scenario, { method: "PATCH", path: `/api/topics/${id}`, body, headers });
      expect(got.rust).toEqual(got.bun);
    });
  }
  for (const [name, body] of [["malformed", "{"], ["null", "null"], ["array", "[]"], ["typo", '{"archive":true}'], ["string flag", '{"archived":"yes"}']]) {
    test(`delete with a ${name} body`, async () => {
      const got = await compare("update", scenario, { method: "DELETE", path: "/api/topics/a", body });
      expect(got.rust).toEqual(got.bun);
    });
  }
  test("delete of an unknown topic", async () => {
    const got = await compare("update", scenario, { method: "DELETE", path: "/api/topics/zz" });
    expect(got.rust).toEqual(got.bun);
  });
});

describe("the routes of topics.ts", () => {
  const scenario: Scenario = {
    topics: { a: topic("a", { systemPrompt: "secret" }), b: topic("b", { links: ["a"], projectPath: "/nowhere/p" }) },
  };
  const cases: Array<[string, Asked]> = [
    ["create", { method: "POST", path: "/api/topics", body: '{"name":"New one"}' }],
    ["create with model, effort and a parent", { method: "POST", path: "/api/topics", body: '{"name":"N","model":"m","effort":"Low","parentId":"a","color":"#000000","provider":"codex","systemPrompt":"s","initialMessage":"   "}' }],
    ["create without a name", { method: "POST", path: "/api/topics", body: "{}" }],
    ["create with a number as name", { method: "POST", path: "/api/topics", body: '{"name":3}' }],
    ["create with a bad effort", { method: "POST", path: "/api/topics", body: '{"name":"N","effort":"huge"}' }],
    ["create with a long first message", { method: "POST", path: "/api/topics", body: `{"name":"N","initialMessage":"${"y".repeat(8001)}"}` }],
    ["create with an unknown worktree", { method: "POST", path: "/api/topics", body: '{"name":"N","worktreeId":"w9"}' }],
    ["create with bad tools", { method: "POST", path: "/api/topics", body: '{"name":"N","tools":"read"}' }],
    ["bulk archive without a flag", { method: "POST", path: "/api/topics/bulk-archive", body: '{"projectPath":"/x"}' }],
    ["bulk archive of nothing", { method: "POST", path: "/api/topics/bulk-archive", body: '{"projectPath":"/x","archived":true}' }],
    ["link without a target", { method: "POST", path: "/api/topics/a/link", body: "{}" }],
    ["link to nothing", { method: "POST", path: "/api/topics/a/link", body: '{"targetId":"zz"}' }],
    ["link", { method: "POST", path: "/api/topics/a/link", body: '{"targetId":"b"}' }],
    ["unlink", { method: "DELETE", path: "/api/topics/b/link/a" }],
    ["unlink of nothing", { method: "DELETE", path: "/api/topics/zz/link/a" }],
    ["reorder without an order", { method: "POST", path: "/api/topics/reorder", body: '{"order":"a"}' }],
    ["reorder", { method: "POST", path: "/api/topics/reorder", body: '{"order":["b","a","zz"]}' }],
    ["unread", { method: "GET", path: "/api/unread" }],
    ["system message without content", { method: "POST", path: "/api/topics/a/system-message", body: '{"content":5}' }],
    ["system message to nothing", { method: "POST", path: "/api/topics/zz/system-message", body: '{"content":"c"}' }],
    ["system message", { method: "POST", path: "/api/topics/a/system-message", body: `{"content":"${"z".repeat(130)}"}` }],
    ["one topic", { method: "GET", path: "/api/topics/a" }],
    ["no such topic", { method: "GET", path: "/api/topics/zz" }],
    ["messages of nothing", { method: "GET", path: "/api/topics/zz/messages" }],
    ["changes of nothing", { method: "GET", path: "/api/topics/zz/changes" }],
    ["diff of nothing", { method: "GET", path: "/api/topics/zz/changes/diff" }],
    ["search without a query", { method: "POST", path: "/api/search", body: '{"query":""}' }],
    ["preview of nothing", { method: "POST", path: "/api/topics/zz/preview" }],
    ["resumable sessions of nothing", { method: "GET", path: "/api/topics/zz/resumable-sessions" }],
    ["resumable sessions without a project", { method: "GET", path: "/api/topics/a/resumable-sessions" }],
    ["adopt an invalid id", { method: "POST", path: "/api/topics/adopt-claude", body: '{"sessionId":"../x"}' }],
    ["adopt without a transcript", { method: "POST", path: "/api/topics/adopt-claude", body: '{"sessionId":"99999999-9999-4999-8999-999999999999"}' }],
    ["move without a path", { method: "POST", path: "/api/sessions/topic%3Aa/move-to-project", body: "{}" }],
    ["move to nowhere", { method: "POST", path: "/api/sessions/topic%3Aa/move-to-project", body: '{"projectPath":"/nowhere/at/all"}' }],
  ];
  for (const [name, asked] of cases) {
    test(name, async () => {
      const got = await compare("topics", scenario, asked);
      expect(got.rust).toEqual(got.bun);
    });
  }
});

describe("ui_state values", () => {
  const values = [
    null, [], 3, {}, { openChatTopicIds: ["t", "u"], activeChatTopicId: "t" },
    { nonChatPanes: [{ id: "browser:t" }, { id: "x" }, null] },
    { panes: { t: { topicId: "t" }, "p:1": { topicId: "t" }, keep: {}, "browser:t": {} }, groups: { g: { paneIds: ["t", "keep", "p:1"], activePaneId: "p:1" }, h: null }, tombstones: { old: 1 } },
    { closedStack: [{ pane: { id: "c", topicId: "t" } }, { pane: null }, null, {}], tombstones: [] },
    { closedStack: [{ pane: { topicId: "t" } }] },
    { panes: { t: {} }, tombstones: Object.fromEntries(Array.from({ length: 503 }, (_, i) => [`k${i}`, i % 7])) },
    { tombstones: { t: 1, "chat:t": 2, other: 3 }, pinnedItems: ["project:t", "project:u"] },
  ];
  for (const op of ["uiPurge", "uiRetract", "uiUnpin"]) {
    test(op, async () => {
      for (const value of values) {
        const want = cases.take<{ value: string; changed: boolean }>(op);
        const theirs = await rust({ op, value, topicId: "t", now: NOW });
        expect(JSON.stringify(theirs.value)).toBe(want.value);
        expect(theirs.changed).toBe(want.changed);
      }
    });
  }
});

describe("project binding", () => {
  test("the model of the last assistant turn", async () => {
    const line = (model: string) => JSON.stringify({ type: "assistant", message: { model } });
    const texts = ["", "x", line("m1"), `${line("m1")}\n${line("<synthetic>")}\n`, `${line("m1")}\n{"assistant","model"`, `${line("m1")}\n{"type":"user"}`];
    for (const text of texts) expect((await rust({ op: "lastModel", text })).model).toBe(cases.take("lastModel"));
  });

  test("the workspace scan", async () => {
    // The order is the one the filesystem lists the folders in.
    expect((await rust({ op: "workspace", dir: workspace })).projects.sort()).toEqual(cases.take<string[]>("workspace").sort());
    expect((await rust({ op: "workspace", dir: join(root, "absent") })).projects).toEqual([]);
  });

  test("a project reference", async () => {
    mkdirSync(join(root, "bound"), { recursive: true });
    const sql = [...SCHEMA, `INSERT INTO topics (id, project_path, archived, updated_at) VALUES ('z', '${join(root, "bound")}', 0, '1')`];
    const refs = ["", "  ", "alpha", "beta", "husk", "bound", "nothing", "../..", join(root, "bound"), join(workspace, "husk"), join(workspace, "a-file"), "/nowhere/at/all"];
    for (const trust of [false, true]) {
      for (const ref of refs) {
        const mine = await rust({ op: "resolveRef", ref, trust, sql, state: { appData, projects: [] } });
        expect([ref, trust, mine.dir]).toEqual([ref, trust, cases.take("resolveRef")]);
      }
    }
  });

  test("an adopted worktree", async () => {
    const project = { id: "p1", name: "P", slug: "p", path: "/nowhere/p" };
    const inputs = [
      { projects: [], worktrees: [], absPath: "/nowhere/wt", adminName: null },
      { projects: [project], worktrees: [], absPath: "/nowhere/wt/12 Fix_Bug", adminName: null },
      { projects: [project], worktrees: [{ id: "w1", projectId: "p1", absPath: "/nowhere/x", name: "fix", status: "ready" }], absPath: "/nowhere/y", adminName: "fix" },
      { projects: [project], worktrees: [{ id: "w1", projectId: "p1", absPath: "/nowhere/x", name: "fix", status: "pending" }], absPath: "/nowhere/x", adminName: null },
      { projects: [project], worktrees: [{ id: "w1", projectId: "p2", absPath: "/nowhere/x", name: "fix" }], absPath: "/nowhere/x", adminName: null },
    ];
    for (const c of inputs) {
      const mine = await rust({
        op: "register", projectDir: project.path, absPath: c.absPath, adminName: c.adminName, branch: "main",
        state: { appData, projects: c.projects, worktrees: Object.fromEntries(c.worktrees.map((w) => [w.id, w])) },
      });
      const want = cases.take<{ result: unknown; created: unknown[] }>("register");
      expect(mine.result).toEqual(want.result);
      const created = mine.effects.filter((e: any) => e.createWorktree).map((e: any) => [e.createWorktree.name, e.createWorktree.source]);
      expect(created).toEqual(want.created);
    }
  });
});
