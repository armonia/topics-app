/**
 * The spec `NativeProvider.sendChat` really composes, run by the real turn
 * host to its `end`. The other contracts write their specs by hand: smaller
 * tool lists, no `topics`, no `delegation`. Here every kind of session that
 * starts a native turn goes through the provider, its spec is read on its way
 * to the broker, and the model calls the tools that spec offers.
 *
 * Real pieces: the provider, the database rows it reads, the broker, the Rust
 * binary, the MCP router behind `/api/topics-tools/call` and
 * `/api/skills/load`. Scripted: the model, and the two session routes
 * `get_goal` and `get_task` read.
 *
 * @covers CCLI-04
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stopOwnAiBridges, testBridgeSocket } from "../../../scripts/stray-ai-bridges";
import { installFakeAnthropic, startFakeAnthropic, type FakeAnthropic, type FakeTool } from "../../../tests/e2e/helpers/fake-anthropic-api";
import type { StreamHandler } from "../types";
import type { TurnSpec } from "./turn-spec";

const scratch = (name: string) => mkdtempSync(join(tmpdir(), `real-spec-${name}-`));
const dataDir = scratch("data");
const home = scratch("home");
const project = scratch("project");
const TOKEN = "d".repeat(64);
const ENV: Record<string, string | undefined> = {
  TOPICS_AI_BRIDGE_SOCKET: testBridgeSocket("real-spec"),
  TOPICS_DATA_DIR: dataDir, TOPICS_HOME: join(home, ".topics"), HOME: home,
  TOPICS_AI_BRIDGE: "1", TOPICS_CREDENTIALS_KEYCHAIN: "0", NO_TLS: "1",
  PORT: undefined, TOPICS_NATIVE_DETACHED: undefined, ANTHROPIC_BASE_URL: undefined,
};
const previousEnv = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
const setEnv = (values: Record<string, string | undefined>) => {
  for (const [k, v] of Object.entries(values)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
};
setEnv(ENV);

const { __resetAiBridgeClientForTests, getAiBridgeClient } = await import("../../lib/ai-bridge-client");
const { NativeProvider } = await import("./provider");
const { closeDatabase, getDatabase, initDatabase } = await import("../../db");
const { insertChatTools } = await import("../../lib/chat-tools");
const { configureNativeHistorySource } = await import("./history-rehydrate");
const { estimateChars } = await import("./compaction");
const { insertSubagent } = await import("../../lib/subagent-store");
const { createMcpRouter } = await import("../../routes/mcp");

let fake: FakeAnthropic;
let undoFake: () => void;
let server: ReturnType<typeof Bun.serve>;

const planAndPage = (page: string): FakeTool[] => [
  { name: "todo_write", input: { todos: [{ content: "PLAN-STEP", status: "in_progress" }] } },
  { name: "web_fetch", input: { url: page } },
];
const inProject: FakeTool[] = [
  { name: "glob", input: { pattern: "**/*.txt" } },
  { name: "grep", input: { pattern: "NEEDLE", path: "." } },
  { name: "read_file", input: { path: "notes/marker.txt" } },
];
const SKILL: FakeTool = { name: "skill", input: { name: "sample" } };
const GOAL: FakeTool = { name: "get_goal", input: {} };
/** The dispatch profile has no goal: a card's agent reads its task. */
const TASK: FakeTool = { name: "get_task", input: { task_id: "t1" } };
/** What each tool's result must contain: its own work, not just an answer. */
const PROOF: Record<string, string> = {
  web_fetch: "PAGE-BODY", glob: "marker.txt", grep: "NEEDLE", read_file: "NEEDLE-IN-FILE", skill: "SKILL-BODY", get_goal: "ship it", get_task: "CARD-TEXT",
};

beforeAll(async () => {
  mkdirSync(join(project, "notes"), { recursive: true });
  writeFileSync(join(project, "notes/marker.txt"), "NEEDLE-IN-FILE\n");
  mkdirSync(join(home, ".claude/skills/sample"), { recursive: true });
  writeFileSync(join(home, ".claude/skills/sample/SKILL.md"), "---\nname: sample\ndescription: a sample\n---\nSKILL-BODY\n");
  mkdirSync(join(home, ".topics"), { recursive: true });
  writeFileSync(join(home, ".topics/daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token: TOKEN, startedAt: "x" }));
  const router = createMcpRouter({
    json: (b: unknown) => Response.json(b),
    readJSON: (r: Request) => r.json().catch(() => null),
    errorResponse: (status: number, message: string) => Response.json({ error: message }, { status }),
  } as never, { home });
  server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/page") return new Response("PAGE-BODY", { headers: { "content-type": "text/plain" } });
      if (url.pathname.endsWith("/goal")) return Response.json({ goal: { id: "g1", content: "ship it" } });
      if (url.pathname.endsWith("/tasks/t1")) return Response.json({ task: { id: "t1", text: "CARD-TEXT", status: "todo" } });
      return (await router(req, url, url.pathname, req.method)) ?? Response.json({ error: "no such route" }, { status: 404 });
    },
  });
  setEnv({ PORT: String(server.port) });
  const page = `http://127.0.0.1:${server.port}/page`;
  const everythingAnd = (own: FakeTool) => [{ tools: [...planAndPage(page), ...inProject, SKILL] }, { tools: [own] }, { text: "ALL-DONE" }];
  const everything = everythingAnd(GOAL);
  fake = await startFakeAnthropic({
    "real-bare": [{ tools: planAndPage(page) }, { tools: [GOAL] }, { text: "ALL-DONE" }],
    "real-project": everything, "real-card": everythingAnd(TASK), "real-child": everything, "real-scheduled": everything,
    "real-no-tools": [{ tools: [{ name: "bash", input: { command: "echo OUT-OF-PROFILE" } }, GOAL] }, { text: "ALL-DONE" }],
    "real-long": [{ text: "ALL-DONE" }],
    "real-at-path": [{ text: "ALL-DONE" }],
    "real-limited": [{ tools: [...inProject, { name: "bash", input: { command: "echo OUT-OF-PROFILE" } }, GOAL] }, { text: "ALL-DONE" }],
  });
  undoFake = installFakeAnthropic(home, fake.baseUrl);
});

afterAll(async () => {
  __resetAiBridgeClientForTests();
  await stopOwnAiBridges();
  closeDatabase();
  undoFake?.();
  await fake?.close();
  server?.stop(true);
  setEnv(previousEnv);
  for (const d of [dataDir, home, project]) rmSync(d, { recursive: true, force: true });
});

/** The level the app gives a new chat; the column's own default, `ask`, refuses `skill` and every Topics tool. */
function addTopic(name: string, opts: { projectPath?: string; mcpPolicy?: string } = {}): string {
  const key = `topic:real-${name}`;
  const now = new Date().toISOString();
  initDatabase(process.cwd(), dataDir).run(
    "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at, project_path, mcp_policy, autonomy_level) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'auto-apply')",
    [`real-${name}`, name, name, key, now, now, opts.projectPath ?? null, opts.mcpPolicy ?? null],
  );
  return key;
}

function addChild(name: string, parent: string, tools: string[] | null): string {
  const key = addTopic(name, { projectPath: project });
  insertSubagent(initDatabase(process.cwd(), dataDir), {
    id: `real-${name}`, parentSessionKey: parent, name, model: null, agentType: null, effort: null, promptSnippet: null,
    cwd: project, branch: null, claudeSessionId: null, createdAt: new Date().toISOString(), runtime: "topics", sessionKey: key, tools,
  });
  return key;
}

/** `ended`: the conversation came back whole to the session, which only the host's `end` line does. */
interface Ran { spec: TurnSpec; results: Array<{ name: string; text: string; isError: boolean }>; ending: string[]; offered: string[]; ended: boolean }

/** One message through the provider: the spec it sent, what each tool answered, how the turn closed. */
async function run(key: string, scen: string, extra = ""): Promise<Ran> {
  const client = getAiBridgeClient();
  const write = client.write.bind(client);
  let spec: TurnSpec | undefined;
  client.write = (id, line) => { spec ??= JSON.parse(line) as TurnSpec; write(id, line); };
  const names = new Map<string, string>();
  const results: Ran["results"] = [];
  const ending: string[] = [];
  const handler: StreamHandler = {
    onTextDelta: () => {},
    onToolStart: (id, name) => { names.set(id, name); },
    onToolResult: (id, r, err) => { results.push({ name: names.get(id) ?? id, text: String(r), isError: err === true }); },
    onDone: () => { ending.push("done"); },
    onError: (e) => { ending.push(`error: ${e}`); },
    onAborted: () => { ending.push("aborted"); },
  };
  const provider = new NativeProvider({ type: "native" });
  try {
    await provider.sendChat(key, `SCEN:${scen}${extra}`, handler, { systemPrompt: "You are in Topics." });
    const session = (provider as unknown as { sessions: Map<string, { history: unknown[] }> }).sessions.get(key);
    return {
      spec: spec!, results, ending, ended: JSON.stringify(session?.history ?? []).includes("ALL-DONE"),
      offered: fake.requests.find((q) => q.scen === scen)?.toolNames ?? [],
    };
  } finally {
    client.write = write;
    provider.stop();
  }
}

const toolNames = (spec: TurnSpec) => spec.tools.map((t) => t.name);
function expectWorked(r: Ran, tools: string[]): void {
  expect(r.ending).toEqual(["done"]);
  expect(r.ended).toBe(true);
  expect(r.results.map((x) => x.name).sort()).toEqual([...tools].sort());
  expect(r.results.filter((x) => x.isError)).toEqual([]);
  for (const { name, text } of r.results) if (PROOF[name]) expect(text).toContain(PROOF[name]);
}
const EVERY_TOOL = ["todo_write", "web_fetch", "glob", "grep", "read_file", "skill", "get_goal"];
/** A floor, not a count: the table grows, and a hand-written spec has two or three. */
const MANY_TOPICS_TOOLS = 40;

describe("the spec of a real native turn, on the turn host", () => {
  test("a chat with no project: the plan, a page and a Topics tool; no file tools", async () => {
    const r = await run(addTopic("bare"), "real-bare");
    expect(r.spec.topics).toMatchObject({ sessionKey: "topic:real-bare" });
    expect(r.spec.delegation).toBeUndefined();
    expect(toolNames(r.spec)).not.toContain("bash");
    expect(toolNames(r.spec)).not.toContain("run_command");
    expectWorked(r, ["todo_write", "web_fetch", "get_goal"]);
  }, 40_000);

  test("a chat with a project: the whole tool list, its Topics context and its delegation counter", async () => {
    const r = await run(addTopic("project", { projectPath: project }), "real-project");
    expect(toolNames(r.spec)).toEqual(expect.arrayContaining([...EVERY_TOOL, "bash", process.platform === "win32" ? "run_script" : "run_command", "spawn_agent"]));
    expect(toolNames(r.spec).filter((n) => r.spec.topicsTools!.includes(n)).length).toBeGreaterThan(MANY_TOPICS_TOOLS);
    expect(r.spec.delegation).toBeDefined();
    expect(r.spec.policy).toBeNull();
    expectWorked(r, EVERY_TOOL);
  }, 40_000);

  test("a card's agent: the dispatch profile", async () => {
    const r = await run(addTopic("card", { projectPath: project, mcpPolicy: "bridge-only" }), "real-card");
    expect(r.spec.topics?.profile).toBe("dispatch");
    expect(toolNames(r.spec)).not.toContain("get_goal");
    expectWorked(r, [...EVERY_TOOL.filter((n) => n !== "get_goal"), "get_task"]);
  }, 40_000);

  test("a sub-agent with every tool", async () => {
    const r = await run(addChild("child", "topic:real-project", null), "real-child");
    expect(r.spec.policy).toEqual({ allowed: null, noDelegation: false });
    expect(r.offered).toContain("spawn_agent");
    expectWorked(r, EVERY_TOOL);
  }, 40_000);

  test("a chat born with a short tool list (CHAT-FORK-06): the host offers only those, and no way to delegate", async () => {
    const session = addTopic("limited-chat", { projectPath: project });
    const tools = ["read_file", "grep", "glob", "get_goal", "spawn_agent"];
    insertChatTools(getDatabase(), session, tools, new Date().toISOString());
    const r = await run(session, "real-limited");
    expect(r.spec.policy).toEqual({ allowed: tools, noDelegation: true });
    expect(r.offered.filter((n) => n !== "tool_search").sort()).toEqual(["get_goal", "glob", "grep", "read_file"]);
    expect(r.results.filter((x) => x.name === "bash").map((x) => x.isError)).toEqual([true]);
  }, 40_000);

  test("a chat born with an empty tool list (CHAT-FORK-06): the host offers nothing, refuses what is called anyway, and the turn ends", async () => {
    const session = addTopic("no-tools", { projectPath: project });
    insertChatTools(getDatabase(), session, [], new Date().toISOString());
    const r = await run(session, "real-no-tools");
    expect(r.spec.policy).toEqual({ allowed: [], noDelegation: true });
    expect(r.offered).toEqual([]);
    expect(r.results.map((x) => [x.name, x.isError])).toEqual([["bash", true], ["get_goal", true]]);
    expect(r.results[0]!.text).not.toContain("OUT-OF-PROFILE\n");
    expect([r.ending, r.ended]).toEqual([["done"], true]);
  }, 40_000);

  // A retrospective of a long chat reads all of it (CHAT-FORK-07); any other chat still comes back small.
  test("1.78 million characters of a limited chat reach the model whole, an ordinary chat is still cut", async () => {
    const rows = Array.from({ length: 1900 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `ROW-${i} `.padEnd(937, "a") }));
    configureNativeHistorySource((key) => (key.includes("long") ? [...rows, { role: "user", content: "the question" }] : []));
    const [limited, ordinary] = [addTopic("long-limited", { projectPath: project }), addTopic("long-ordinary", { projectPath: project })];
    getDatabase().run("UPDATE topics SET model = 'claude-opus-5-6' WHERE session_key IN (?, ?)", [limited, ordinary]);
    insertChatTools(getDatabase(), limited, ["read_file"], new Date().toISOString());
    // the folder is an agent's with a low ceiling of its own: not for a chat made to be read
    const before = { JARVIS_CHANNELS_HOME: process.env.JARVIS_CHANNELS_HOME, APP_DATA_DIR: process.env.APP_DATA_DIR };
    setEnv({ JARVIS_CHANNELS_HOME: join(home, "channels"), APP_DATA_DIR: join(home, "app-data") });
    for (const dir of ["channels", "app-data"]) mkdirSync(join(home, dir), { recursive: true });
    writeFileSync(join(home, "channels/engine.json"), JSON.stringify({ agents: { main: { workspace: project } } }));
    writeFileSync(join(home, "app-data/agent-engine.json"), JSON.stringify({ agents: { main: { compactAtTokens: 30_000 } } }));
    const whole = await run(limited, "real-long");
    expect(whole.spec).not.toHaveProperty("compactAtTokens");
    expect([whole.ending, whole.ended]).toEqual([["done"], true]);
    expect(estimateChars(whole.spec.history as never)).toBeGreaterThanOrEqual(1900 * 937);
    // and the host compacts nothing on its way out
    const sent = JSON.stringify(fake.requests.findLast((q) => q.scen === "real-long")!.body);
    expect(rows.filter((r) => !sent.includes(r.content.slice(0, 12)))).toEqual([]);
    const cut = await run(ordinary, "real-long");
    expect(cut.spec.compactAtTokens).toBe(30_000);
    setEnv(before);
    expect(estimateChars(cut.spec.history as never)).toBeLessThan(110_000 * 4 * 0.4 + 1000);
    configureNativeHistorySource(() => []);
  }, 60_000);

  // The channels service hands such a chat text written by strangers (RETRO-07): a path in it stays text.
  test("a path written as @/path in the message attaches no file", async () => {
    const session = addTopic("at-path", { projectPath: project });
    insertChatTools(getDatabase(), session, [], new Date().toISOString());
    const path = join(project, "notes/marker.txt");
    const r = await run(session, "real-at-path", `\n@${path}\nread @${path} and @notes/marker.txt`);
    expect([r.ending, r.ended]).toEqual([["done"], true]);
    const sent = JSON.stringify(fake.requests.filter((q) => q.scen === "real-at-path").map((q) => q.body));
    expect(sent).toContain(`read @${path} and @notes/marker.txt`);
    expect(sent).not.toContain("NEEDLE-IN-FILE");
  }, 40_000);

  test("a sub-agent of a sub-agent with a short tool list: only those are offered, a call outside them is refused and the turn goes on", async () => {
    const allowed = ["read_file", "grep", "glob", "get_goal", "spawn_agent"];
    const r = await run(addChild("limited", "topic:real-child", allowed), "real-limited");
    expect(r.spec.policy).toEqual({ allowed, noDelegation: true });
    expect(r.spec.delegation).toBeUndefined();
    expect(r.offered.filter((n) => n !== "tool_search").sort()).toEqual(["get_goal", "glob", "grep", "read_file"]);
    const refused = r.results.filter((x) => x.name === "bash");
    expect(refused).toHaveLength(1);
    expect(refused[0]!.isError).toBe(true);
    expect(refused[0]!.text).not.toContain("OUT-OF-PROFILE\n");
    expectWorked({ ...r, results: r.results.filter((x) => x.name !== "bash") }, ["read_file", "grep", "glob", "get_goal"]);
  }, 40_000);

  test("a scheduled job's chat, which nobody is watching", async () => {
    const r = await run(addTopic("scheduled", { projectPath: project }), "real-scheduled");
    expect(toolNames(r.spec)).toEqual(expect.arrayContaining(EVERY_TOOL));
    expectWorked(r, EVERY_TOOL);
  }, 40_000);
});
