/**
 * The Rust context and memory routes, held to what Bun answered (the contract's
 * golden, and `parity.cases.json`), over HTTP.
 *
 * A stand-in front asks the Rust driver first and hands the Rust server, running
 * without Bun (`TOPICS_RUST_SOLO=1`), what it leaves. First the S8 contract cases
 * through it, against the recorded golden; then the reads the contract records
 * little or nothing of.
 *
 *   cargo build --release --manifest-path server-rs/Cargo.toml
 *   cargo build --release --manifest-path native/server-context/Cargo.toml
 *   bun test ./native/server-context/parity.test.ts
 *
 * @covers RUSTSRV-01
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { answer } from "../../tests/contract/runner";
import { writeFixtureRepo, type Case } from "../../tests/contract/cases";
import { startTarget, type Target } from "../../tests/contract/target";
import { cases as contractCases } from "../../tests/contract/slices/s8";
import { recordedCases } from "../recorded";

const SERVER = join(import.meta.dir, "../../server-rs/target/release", process.platform === "win32" ? "topics-server-rs.exe" : "topics-server-rs");
const cases = recordedCases(import.meta.path);

const DRIVER = process.env.TOPICS_CONTEXT_DRIVER
  ?? join(import.meta.dir, "target/release", process.platform === "win32" ? "driver.exe" : "driver");

/** Method and path of what Rust answers; a route not listed here must be left to Bun. */
const TAKEN: Array<[string, RegExp]> = [
  ["GET", /^\/api\/context(\/cost)?$/],
  ["GET|PUT", /^\/api\/memory(\/global)?$/],
  ["DELETE", /^\/api\/memory\/(global|topic\/[^/]+)$/],
  ["GET|PUT", /^\/api\/memory\/[^/]+$/],
  ["POST", /^\/api\/memory\/[^/]+\/append$/],
  ["GET|POST", /^\/api\/handoffs$/],
  ["GET", /^\/api\/handoffs\/next$/],
  ["GET|POST", /^\/api\/memory-stores(\/(retire|recall|search|docs-search|docs-stats|docs-reindex|turn))?$/],
  ["GET|POST", /^\/api\/memory-stores\/[^/]+\/cards\/[^/]+$/],
  ["POST", /^\/api\/memory-stores\/[^/]+\/cards\/[^/]+\/archive$/],
  ["GET", /^\/api\/harness-startup$/],
  ["POST", /^\/api\/harness-startup\/switch$/],
  ["GET", /^\/api\/tool-sources$/],
  ["POST", /^\/api\/tool-sources\/park$/],
];

type Answer = { forward: true } | { status: number; body: string };

function startDriver(target: Target) {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-context/Cargo.toml`);
  const env = { PATH: process.env.PATH, HOME: target.home, DATA_DIR: target.dataDir, APP_DATA_DIR: target.appDataDir, TZ: "UTC" };
  const child = spawn(DRIVER, [], { env: env as unknown as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<(line: string) => void> = [];
  createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.(line));
  return {
    stop: () => child.kill(),
    ask: (message: unknown) => new Promise<Answer>((done) => {
      waiting.push((line) => done(JSON.parse(line) as Answer));
      child.stdin!.write(`${JSON.stringify(message)}\n`);
    }),
  };
}

/** The Rust server without Bun, which keeps the state. */
let server: Target;
/** Bun's list of providers, which the context estimate reads. */
let providers: unknown;
let repo: string;
let driver: ReturnType<typeof startDriver>;
let front: ReturnType<typeof Bun.serve>;
const answeredByRust = new Set<string>();

beforeAll(async () => {
  const before = process.env.TOPICS_CONTRACT_SERVER_CMD;
  process.env.TOPICS_CONTRACT_SERVER_CMD = JSON.stringify(["env", "TOPICS_RUST_SOLO=1", "TOPICS_RUST_GATE=1", SERVER]);
  try {
    server = await startTarget();
  } finally {
    if (before === undefined) delete process.env.TOPICS_CONTRACT_SERVER_CMD;
    else process.env.TOPICS_CONTRACT_SERVER_CMD = before;
  }
  providers = cases.take("providers snapshot");
  repo = writeFixtureRepo(server);
  driver = startDriver(server);
  front = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    maxRequestBodySize: 64 * 1024 * 1024,
    async fetch(req) {
      const url = new URL(req.url);
      const headers = new Headers(req.headers);
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
      const taken = TAKEN.some(([methods, path]) => methods.split("|").includes(req.method) && path.test(url.pathname));
      // Only the small bodies of these routes go to the driver.
      if (url.pathname.startsWith("/api/")) {
        const snapshot = url.pathname.startsWith("/api/context") ? providers : null;
        const reply = await driver.ask({
          method: req.method, path: url.pathname, query: url.search.slice(1), snapshot,
          body: body && body.byteLength < 1_000_000 ? new TextDecoder().decode(body) : "",
        });
        if (!("forward" in reply)) {
          answeredByRust.add(`${req.method} ${url.pathname}`);
          expect(taken, `Rust took ${req.method} ${url.pathname}`).toBe(true);
          return new Response(reply.body, { status: reply.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
        }
      }
      const res = await fetch(server.base + url.pathname + url.search, { method: req.method, headers, body, redirect: "manual", decompress: false } as RequestInit);
      return new Response(res.body, { status: res.status, headers: res.headers });
    },
  });
}, 120_000);

afterAll(async () => {
  front?.stop(true);
  driver?.stop();
  await server?.stop();
}, 60_000);

/** What names one run: its folders, the ids made in it and the moment of asking. */
function still(text: string): string {
  const now = Date.now();
  const ids = new Map<string, string>();
  const root = dirname(server.home);
  return text.replaceAll(root, "<root>").replaceAll(root.replace(/[^A-Za-z0-9]/g, "-"), "<root as a folder name>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => ids.get(id) ?? ids.set(id, `<id ${ids.size + 1}>`).get(id)!)
    .replace(/\b1\d{12}(\.\d+)?\b/g, (ms) => (Math.abs(now - Number(ms)) < 600_000 ? "<now>" : ms))
    .replace(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(\.\d{3})?Z?/g, (iso) => (Math.abs(now - Date.parse(iso.replace(" ", "T").replace(/Z?$/, "Z"))) < 600_000 ? "<now>" : iso))
    .replace(/\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d(-\d{3})?Z?/g, "<stamp>");
}

/** Holds `got` to Bun's recorded answer for `key`. */
function held<T>(key: string, got: T): void {
  expect({ key, got }).toEqual({ key, got: cases.take<T>(key) });
}

/**
 * The front sets fewer headers than Bun's HTTP layer adds around a handler, so
 * only status and body are compared here: headers are the front's.
 */
describe("S8 contract cases, the taken routes answered by Rust", () => {
  const names = contractCases({ home: "/unused", dataDir: "/unused" } as Target, "/unused").map((c) => c.name);
  let built: Case[];
  for (const [i, name] of names.entries()) {
    test(name, async () => {
      built ??= contractCases(server, repo);
      const c = built[i]!;
      const got = await answer({ ...server, base: `http://127.0.0.1:${front.port}` }, repo, c) as { request: string; status: number; body: unknown };
      const [method, path] = got.request.split(" ") as [string, string];
      if (TAKEN.some(([m, p]) => m.split("|").includes(method) && p.test(path))) {
        const expected = JSON.parse(readFileSync(join(import.meta.dir, "../../tests/contract/golden/s8.json"), "utf8"))[`${c.method} ${name}`];
        expect({ status: got.status, body: got.body }).toEqual({ status: expected.status, body: expected.body });
      }
    }, 30_000);
  }
  test("every taken route the contract asks was answered by Rust", () => {
    const shapes = new Set([...answeredByRust].map((r) => r.replace(/[0-9a-f-]{36}/, ":id").replace(/cards\/[^/]+/, "cards/:file")));
    // The other taken routes have no S8 case: the reads below hold them.
    expect(shapes.size).toBe(17);
  });
});

const write = (file: string, content: unknown): void => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
};

/** A session with a recorded request, so the startup has every kind of layer. */
function transcript(session: string, answered: boolean): string {
  const attachment = (a: object) => ({ type: "attachment", attachment: a });
  const lines: object[] = [
    { type: "api-request-shape", shapeHash: "s1", sessionId: session, timestamp: "2026-01-02T03:04:05.000Z", version: "2.1.400", cwd: "/work/é", shape: {
      system: [{ type: "text", text: "You are a harness. ".repeat(40) }],
      tools: [
        { name: "Bash", description: "run a command", input_schema: { type: "object", properties: { command: { type: "string", description: "what to run" } } } },
        { name: "Read", description: "read a file 😀", input_schema: { type: "object" } },
        { name: "mcp__contract-gateway__contract-child__do", description: "a child tool", input_schema: {} },
        { name: "mcp__11111111-2222-4333-8444-555555555555__go" },
        { name: "DeferredToolPlaceholder" }, { name: "Skipped", defer_loading: true },
      ],
    } },
    { type: "api-request-blob", hash: "m1", message: { role: "user", content: [{ type: "text", text: "<system-reminder>be brief and careful</system-reminder>What is the answer to this question?" }, { type: "tool_result", content: [{ type: "text", text: "done" }] }] } },
    { type: "api-request-blob", hash: "m2", message: { role: "system", content: "Project instructions, a paragraph long enough to be removed.\nand more system text" } },
    { type: "api-request", id: "r1", shapeHash: "s1", tail: ["m1", "m2"], timestamp: "2026-01-02T03:04:06.000Z", params: { model: "claude-opus-5" } },
    attachment({ type: "instructions", files: [
      { type: "Project", path: "/work/é/CLAUDE.md", content: "Project instructions, a paragraph long enough to be removed." },
      { type: "AutoMem", path: "/home/x/.claude/projects/p/memory/MEMORY.md", content: "- a memory line that is long enough" },
    ] }),
    attachment({ type: "skill_listing", content: "- contract-skill: does the thing\n- plugin:other (alias): another\n- bare:\nnot a skill" }),
    attachment({ type: "deferred_tools_delta", addedNames: ["One", "Two"] }),
    attachment({ type: "agent_listing_delta", addedLines: ["- helper: helps"] }),
    attachment({ type: "mcp_instructions_delta", addedNames: ["11111111-2222-4333-8444-555555555555", "plain"], addedBlocks: ["# Title\nClaude Docs: living docs", "plain server"] }),
    attachment({ type: "output_style_instructions", style: { name: "terse", prompt: "Answer in few words." } }),
    attachment({ type: "hook_success", hookEvent: "SessionStart", command: "python3 /opt/hooks/start.py", stdout: "context from the start hook" }),
    attachment({ type: "hook_success", hookEvent: "UserPromptSubmit", command: "[ -n \"$X\" ] || recall --q", stdout: "{\"hookSpecificOutput\":{\"additionalContext\":\"recalled text\"}}" }),
    attachment({ type: "hook_additional_context", hookName: "UserPromptSubmit", content: ["recalled text", "unmatched context"] }),
  ];
  if (answered) lines.push({ type: "assistant", requestRef: "r1", message: { usage: { input_tokens: 1234, cache_creation_input_tokens: 5000, cache_read_input_tokens: 7001 } } });
  return `${lines.map((l) => JSON.stringify(l)).join("\n")}\nnot json\n`;
}

describe("reads, held to what Bun answered", () => {
  let topic: { id: string; sessionKey: string };

  beforeAll(async () => {
    const { home, dataDir } = server;
    const channels = join(home, "Library/Application Support/jarvis-channels");
    const workspace = join(home, "agents/other");
    write(join(channels, "engine.json"), { agents: {
      contract: { workspace: join(home, "agents/contract") },
      other: { workspace: "~/agents/other", memory: [{ storeId: "agent:contract", scope: "readonly" }, { storeId: "project:-work-topics-app", scope: "shared" }, { storeId: "nope", scope: "shared" }] },
    } });
    write(join(workspace, "memory/one.md"), "---\nname: \"One Card\"\ndescription: about herons\ntype: user\n---\n\n" + `${"filler text ".repeat(30)}The HERON waits é 😀 by the water. ${"tail ".repeat(30)}`);
    write(join(workspace, "memory/two.md"), "no front matter, a heron too\n\n" + "x".repeat(2000));
    write(join(workspace, "memory/ARCHIVE.md"), "old heron");
    write(join(home, ".claude/projects/-work-topics-app/memory/MEMORY.md"), "line\n".repeat(150));
    write(join(home, ".claude/projects/-work-topics-app/memory/p.md"), "---\nname: p\n---\nheron project");
    write(join(home, ".claude/projects/-lonely-repo/memory/q.md"), "nobody receives this heron");
    write(join(home, ".claude/projects/-work-topics-app/11111111-1111-4111-8111-111111111111.jsonl"), transcript("11111111-1111-4111-8111-111111111111", true));
    await Bun.sleep(20);
    write(join(home, ".claude/projects/-work-topics-app/22222222-2222-4222-8222-222222222222.jsonl"), transcript("22222222-2222-4222-8222-222222222222", false));
    write(join(home, ".claude/settings.json"), { permissions: { deny: ["Bash", 3] }, skillOverrides: { a: "name-only", b: 1 } });

    topic = await (await fetch(`${server.base}/api/topics`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Parity" }) })).json() as typeof topic;
    const context = join(home, "note é.txt");
    write(context, "a context file ".repeat(20));
    const db = new Database(join(dataDir, "topics.db"));
    db.run("PRAGMA busy_timeout = 5000");
    db.run("UPDATE topics SET system_prompt = ?, model = ? WHERE id = ?", ["Be brief. 😀".repeat(9), "claude-code:claude-opus-4-8", topic.id]);
    db.run("INSERT INTO topic_context_files (topic_id, file_path) VALUES (?, ?)", [topic.id, context]);
    const add = db.prepare(`INSERT INTO messages (id, session_key, role, content, timestamp, sort_order, parent_id, branch_index, tool_calls, blocks, usage_prompt_tokens, usage_completion_tokens, cost_cents, model)
      VALUES (?, ?, ?, ?, '2026-01-02T03:04:05.000Z', ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const calls = JSON.stringify([{ id: "1", name: "Bash", tokens: 120_000 }, { id: "2", name: "Read" }, { id: "3", name: "Read", tokens: 250_321 }]);
    const block = JSON.stringify([{ kind: "tool", toolCall: { id: "b", name: "Bash", args: {} } }, { kind: "text", text: "x".repeat(600) }]);
    add.run("p1", topic.sessionKey, "user", "question é ".repeat(30), 0, null, 0, null, null, null, null, null, null);
    add.run("p2", topic.sessionKey, "assistant", "answer ".repeat(50), 1, "p1", 0, Bun.zstdCompressSync(Buffer.from(calls)), null, 370_321, 900, 123.5, "claude-opus-4-8");
    add.run("p3", topic.sessionKey, "assistant", "a branch not taken", 2, "p1", 1, null, null, null, null, null, null);
    add.run("p4", topic.sessionKey, "user", "and then?", 3, "p2", 0, null, null, null, null, null, null);
    add.run("p5", topic.sessionKey, "assistant", "done", 4, "p4", 0, null, Bun.zstdCompressSync(Buffer.from(block)), 1000, 5, 0.25, "claude-sonnet-5-6");
    db.run("INSERT INTO session_context (session_key, used_tokens, window_tokens, estimated, model, measured_at) VALUES (?, 260000, 200000, 0, 'claude-sonnet-5', '2026-01-02T03:04:05.000Z')", [topic.sessionKey]);
    db.close();
    for (const [method, url] of [["POST", "/api/memory-stores/docs-reindex"]] as const) {
      await fetch(`http://127.0.0.1:${front.port}${url}`, { method });
    }
  }, 60_000);

  const session = () => `sessionKey=${encodeURIComponent(topic.sessionKey)}`;
  const reads: Array<[string, () => string]> = [
    ["context estimate", () => `/api/context?${session()}`],
    ["context estimate of no chat", () => "/api/context?sessionKey=nobody"],
    ["context estimate without a session", () => "/api/context"],
    ["context cost", () => `/api/context/cost?${session()}`],
    ["context cost of a prefix", () => `/api/context/cost?${session()}&messages=2.7`],
    ["context cost of no chat", () => "/api/context/cost?sessionKey=nobody"],
    ["retired global memory", () => "/api/memory"],
    ["memory of a chat called global", () => "/api/memory/global"],
    ["memory of a chat called topic", () => "/api/memory/topic"],
    ["handoffs", () => "/api/handoffs"],
    ["stores", () => "/api/memory-stores"],
    ["search", () => "/api/memory-stores/search?q=%20Heron%20"],
    ["search nothing", () => "/api/memory-stores/search?q="],
    ["recall", () => "/api/memory-stores/recall?q=heron"],
    ["docs search", () => "/api/memory-stores/docs-search?q=heron+water+filler"],
    ["docs search, one", () => "/api/memory-stores/docs-search?q=heron&limit=1"],
    ["docs stats", () => "/api/memory-stores/docs-stats"],
    ["turn of an agent", () => "/api/memory-stores/turn?agent=other"],
    ["turn without an agent", () => "/api/memory-stores/turn"],
    ["card", () => "/api/memory-stores/agent%3Aother/cards/one.md"],
    ["startup", () => "/api/harness-startup"],
    ["startup of a session", () => "/api/harness-startup?session=11111111-1111-4111-8111-111111111111"],
    ["startup of no session", () => "/api/harness-startup?session=none"],
    ["startup with a bad id", () => "/api/harness-startup?session=a%20b"],
    ["startup of an unknown harness", () => "/api/harness-startup?harness=none"],
  ];
  for (const [name, url] of reads) {
    test(name, async () => {
      const ask = async (base: string) => {
        const res = await fetch(base + url());
        return still(`${res.status} ${await res.text()}`);
      };
      answeredByRust.clear();
      const got = await ask(`http://127.0.0.1:${front.port}`);
      expect(answeredByRust.size, "answered by Rust").toBe(1);
      held(name, got);
    });
  }

  test("a switch writes the same settings bytes", async () => {
    const file = join(server.home, ".claude/settings.json");
    const before = `{\n\t"permissions": { "deny": ["Bash", "mcp__a"] },\n\t"note": "é 😀",\n\t"skillOverrides": {}\n}\n`;
    const edits = [{ deny: "WebFetch", on: false }, { deny: "Bash", on: true }, { skill: "x:y", state: "name-only" }, { skill: "x:y", state: "on" }];
    const run = async (base: string) => {
      write(file, before);
      const seen: string[] = [];
      for (const edit of edits) {
        const res = await fetch(`${base}/api/harness-startup/switch`, { method: "POST", body: JSON.stringify(edit) });
        const body = await res.json() as { backup?: string | null };
        delete body.backup;
        seen.push(`${res.status} ${JSON.stringify(body)}`, readFileSync(file, "utf8"));
      }
      return seen;
    };
    held("switch: answers and settings bytes", await run(`http://127.0.0.1:${front.port}`));
  });

  test("an archive writes the same files", async () => {
    const folder = join(server.home, "agents/other/memory");
    const card = "/api/memory-stores/agent%3Aother/cards/one.md/archive";
    const files = () => Object.fromEntries(readdirSync(folder).filter((f) => f.endsWith(".md")).sort().map((f) => [f, readFileSync(join(folder, f), "utf8")]));
    const before = files();
    const run = async (base: string) => {
      for (const [name, text] of Object.entries(before)) write(join(folder, name), text);
      const res = await fetch(base + card, { method: "POST" });
      return { status: res.status, files: files() };
    };
    held("archive: status and files", await run(`http://127.0.0.1:${front.port}`));
  });
});
