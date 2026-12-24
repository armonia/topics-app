/**
 * The Rust topics routes against Bun's own code on the same inputs: the same
 * topics, the same request, then status, body, rows saved and frames sent.
 *
 *   cargo build --release --manifest-path native/server-chat-api/Cargo.toml
 *   bun test ./native/server-chat-api/topics.parity.test.ts
 *
 * @covers RUSTSRV-01
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createTopicsRouter } from "../../server/routes/topics";
import { createProjectBinding } from "../../server/routes/topics-projects";
import {
  removeProjectPinFromUiStateValue, removeTopicFromUiStateValue, retractTopicTombstoneFromUiStateValue,
} from "../../server/routes/topics-ui-state";
import { createTopicUpdateRoutes } from "../../server/routes/topics-update";

const DRIVER = process.env.TOPICS_DRIVER ?? join(import.meta.dir, "target/release", process.platform === "win32" ? "topics_driver.exe" : "topics_driver");
const NOW = 1_767_323_045_000;

const root = realpathSync(mkdtempSync(join(tmpdir(), "topics-parity-")));
const appData = join(root, "app");
const workspace = join(appData, "workspace");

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
  setSystemTime();
  child?.stdin?.end();
  rmSync(root, { recursive: true, force: true });
});

const SCHEMA = [
  "CREATE TABLE topics (id TEXT PRIMARY KEY, parent_id TEXT, project_path TEXT, archived INTEGER, updated_at TEXT, sort_order INTEGER)",
  "CREATE TABLE claude_code_sessions (session_key TEXT PRIMARY KEY, claude_session_id TEXT, created_at TEXT, updated_at TEXT, jsonl_path TEXT, import_offset INTEGER)",
  "CREATE TABLE tasks (assigned_topic_id TEXT)",
  "CREATE TABLE ui_state (key TEXT PRIMARY KEY, value TEXT, payload_version INTEGER, server_seq INTEGER, updated_at TEXT)",
];

const topic = (id: string, more: object = {}) => ({
  id, name: `Chat ${id}`, slug: `chat-${id}`, parentId: null, links: [] as string[], sessionKey: `topic:${id}`,
  color: "#111111", icon: "MessageSquare", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  archived: false, systemPrompt: "", autonomyLevel: "auto-apply", ...more,
});

interface Scenario { topics?: Record<string, object>; sql?: string[]; messages?: Record<string, object[]>; worktrees?: Record<string, object> }

function bunSide(scenario: Scenario) {
  const topics = new Map(Object.entries(structuredClone(scenario.topics ?? {}) as Record<string, any>));
  const effects: object[] = [];
  const db = new Database(":memory:");
  for (const sql of [...SCHEMA, ...(scenario.sql ?? [])]) db.exec(sql);
  const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
  const messages = scenario.messages ?? {};
  const ctx: any = {
    db,
    APP_DATA_DIR: appData,
    json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    errorResponse: (status: number, message: string) => new Response(JSON.stringify({ error: message }), { status }),
    readJSON: async (req: Request) => { try { return await req.json(); } catch { return null; } },
    matchRoute: (pathname: string, pattern: string) => {
      const want = pattern.split("/"), got = pathname.split("/");
      if (want.length !== got.length) return null;
      const params: Record<string, string> = {};
      for (let i = 0; i < want.length; i++) {
        if (want[i].startsWith(":")) params[want[i].slice(1)] = decodeURIComponent(got[i]);
        else if (want[i] !== got[i]) return null;
      }
      return params;
    },
    slugify: (name: string) => name.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""),
    getTopicById: (id: string) => structuredClone(topics.get(id)) ?? null,
    getTopicBySessionKey: (key: string) => structuredClone([...topics.values()].find((t) => t.sessionKey === key)) ?? null,
    countTopics: () => topics.size,
    topicIdsInProject: (path: string) => [...topics.values()].filter((t) => t.projectPath === path).map((t) => t.id),
    saveSingleTopic: (t: any) => { topics.set(t.id, plain(t)); effects.push({ save: plain(t) }); },
    saveUnreadEntries: () => {},
    loadUnread: () => ({ a: { lastReadAt: "2026-01-01T00:00:00.000Z", unreadCount: 2 } }),
    loadLocalMessages: (key: string) => messages[key] ?? [],
    appendLocalMessage: (_key: string, role: string, content: string) => ({ id: "stored-1", role, content, timestamp: "2026-01-02T03:04:05.000Z" }),
    bumpUnread: () => 1,
    broadcastToAll: (frame: unknown) => effects.push({ broadcast: plain(frame) }),
    broadcastToTopicSubscribers: () => {},
    worktreeStore: { get: (id: string) => scenario.worktrees?.[id] ?? null, getByAbsPath: () => null, listNamesForProject: () => new Set() },
    projectStore: { list: () => [], getByPath: () => null, slugify: (s: string) => s.toLowerCase() },
    activeStreams: new Map(),
    searchTranscripts: () => [],
    getTerminalSessionById: () => null,
  };
  return { ctx, effects };
}

interface Asked { method: string; path: string; body?: string; headers?: Record<string, string> }

/** Frames about the unread counters and attention come from modules of other owners. */
const ours = (effects: any[]) => effects.filter((e) => e.save || (e.broadcast && !/^(unread|attention|notification|ui-state)/.test(e.broadcast.type)));
const settled = (v: unknown) => JSON.parse(JSON.stringify(v ?? null)
  .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, "<time>")
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
  .replace(/topic:[0-9a-f]{8}/g, "topic:<8>"));

async function compare(router: "update" | "topics", scenario: Scenario, asked: Asked) {
  const { ctx, effects } = bunSide(scenario);
  const url = new URL(`http://parity${asked.path}`);
  const req = new Request(url, { method: asked.method, body: asked.body, headers: asked.headers });
  const run = router === "update"
    ? createTopicUpdateRoutes(ctx, { resolveProvider: () => { throw new Error("no provider"); }, broadcastContextForModelChange: () => {}, browserService: undefined, stopTopicProcesses: () => {} })
    : createTopicsRouter(ctx);
  const res = (await run(req, url, url.pathname, asked.method))!;
  const bun = { status: res.status, body: await res.json() };
  const reply = await rust({
    op: "route", sql: [...SCHEMA, ...(scenario.sql ?? [])],
    state: { ...scenario, appData, cwd: process.cwd(), unread: ctx.loadUnread(), refusedPaths: [] },
    request: { method: asked.method, path: url.pathname, query: [...url.searchParams], headers: Object.entries(asked.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]), body: asked.body ?? "" },
  });
  expect(reply.sqlError).toBeUndefined();
  return { bun: { answer: settled(bun), effects: settled(ours(effects)) }, rust: { answer: settled(reply.answer), effects: settled(ours(reply.effects)) } };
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
  const ops = [
    ["uiPurge", removeTopicFromUiStateValue], ["uiRetract", retractTopicTombstoneFromUiStateValue], ["uiUnpin", removeProjectPinFromUiStateValue],
  ] as const;
  for (const [op, bun] of ops) {
    test(op, async () => {
      setSystemTime(new Date(NOW));
      try {
        for (const value of values) {
          const mine = structuredClone(value) as any;
          const changed = bun(mine, "t");
          const theirs = await rust({ op, value, topicId: "t", now: NOW });
          expect(JSON.stringify(theirs.value)).toBe(JSON.stringify(mine));
          expect(theirs.changed).toBe(changed);
        }
      } finally {
        setSystemTime();
      }
    });
  }
});

describe("project binding", () => {
  const binding = (projects: any[] = [], worktrees: any[] = []) => {
    const { ctx } = bunSide({ sql: [`INSERT INTO topics (id, project_path, archived, updated_at) VALUES ('z', '${join(root, "bound")}', 0, '1')`] });
    const effects: object[] = [];
    ctx.projectStore = { list: () => projects, getByPath: (p: string) => projects.find((x) => x.path === p) ?? null, slugify: (s: string) => s.toLowerCase() };
    ctx.worktreeStore = {
      getByAbsPath: (p: string) => worktrees.find((w) => w.absPath === p) ?? null,
      listNamesForProject: () => new Set(worktrees.map((w) => w.name)),
      update: () => {}, create: (row: object) => { effects.push(row); return { id: "wt-new" }; },
    };
    return { api: createProjectBinding(ctx), effects };
  };

  test("the model of the last assistant turn", async () => {
    const line = (model: string) => JSON.stringify({ type: "assistant", message: { model } });
    const texts = ["", "x", line("m1"), `${line("m1")}\n${line("<synthetic>")}\n`, `${line("m1")}\n{"assistant","model"`, `${line("m1")}\n{"type":"user"}`];
    const { api } = binding();
    for (const text of texts) expect((await rust({ op: "lastModel", text })).model).toBe(api.lastTranscriptModel(text));
  });

  test("the workspace scan", async () => {
    expect((await rust({ op: "workspace", dir: workspace })).projects).toEqual(binding().api.getWorkspaceProjects());
    expect((await rust({ op: "workspace", dir: join(root, "absent") })).projects).toEqual([]);
  });

  test("a project reference", async () => {
    mkdirSync(join(root, "bound"), { recursive: true });
    const sql = [...SCHEMA, `INSERT INTO topics (id, project_path, archived, updated_at) VALUES ('z', '${join(root, "bound")}', 0, '1')`];
    const refs = ["", "  ", "alpha", "beta", "husk", "bound", "nothing", "../..", join(root, "bound"), join(workspace, "husk"), join(workspace, "a-file"), "/nowhere/at/all"];
    for (const trust of [false, true]) {
      for (const ref of refs) {
        const bun = binding().api.resolveProjectRef(ref, { trustRawPaths: trust });
        const mine = await rust({ op: "resolveRef", ref, trust, sql, state: { appData, projects: [] } });
        expect([ref, trust, mine.dir]).toEqual([ref, trust, bun]);
      }
    }
  });

  test("an adopted worktree", async () => {
    const project = { id: "p1", name: "P", slug: "p", path: "/nowhere/p" };
    const cases = [
      { projects: [], worktrees: [], absPath: "/nowhere/wt", adminName: null },
      { projects: [project], worktrees: [], absPath: "/nowhere/wt/12 Fix_Bug", adminName: null },
      { projects: [project], worktrees: [{ id: "w1", projectId: "p1", absPath: "/nowhere/x", name: "fix", status: "ready" }], absPath: "/nowhere/y", adminName: "fix" },
      { projects: [project], worktrees: [{ id: "w1", projectId: "p1", absPath: "/nowhere/x", name: "fix", status: "pending" }], absPath: "/nowhere/x", adminName: null },
      { projects: [project], worktrees: [{ id: "w1", projectId: "p2", absPath: "/nowhere/x", name: "fix" }], absPath: "/nowhere/x", adminName: null },
    ];
    for (const c of cases) {
      const { api, effects } = binding(c.projects, c.worktrees);
      const bun = api.registerAdoptedWorktree(project.path, c.absPath, c.adminName, "main");
      const mine = await rust({
        op: "register", projectDir: project.path, absPath: c.absPath, adminName: c.adminName, branch: "main",
        state: { appData, projects: c.projects, worktrees: Object.fromEntries(c.worktrees.map((w) => [w.id, w])) },
      });
      expect(mine.result).toEqual(bun);
      const created = mine.effects.filter((e: any) => e.createWorktree).map((e: any) => [e.createWorktree.name, e.createWorktree.source]);
      expect(created).toEqual(effects.map((r: any) => [r.name, r.source]));
    }
  });
});
