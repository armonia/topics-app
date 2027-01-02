/**
 * The context area in Rust on database rows and files held to what Bun's
 * functions answered on the same ones (`context.cases.json`). The ports of the
 * Rust side answer with what Bun's modules answered, so only the translated code
 * is compared. The world sits in a fixed folder under /tmp: run one at a time.
 *
 *   cargo build --release --manifest-path native/server-prompt/Cargo.toml
 *   bun test ./native/server-prompt/parity/
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDriver } from "./run";

type Topic = Record<string, any>;
import { recordedCases } from "../../recorded";
import { migratedDatabase } from "../../chat-schema";

// A fixed folder, not a random one: slot hashes and size estimates are made of the
// paths, so they are the recorded ones only if the paths are.
const root = process.platform === "win32" ? join(tmpdir(), "topics-parity-context") : "/tmp/topics-parity-context";
const recorded = recordedCases(import.meta.path);
const home = join(root, "home");
const state = join(root, "state");
const project = join(root, "project");
const worktree = join(root, "worktree");
const bare = join(root, "bare");
const previousHome = process.env.HOME;
let db: Database;
let dbPath: string;
let driver: ReturnType<typeof startDriver>;
let topics: Topic[];
let cwds: Record<string, string>;

function put(path: string, content: string) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
}

function topic(id: string, extra: Partial<Topic> = {}): Topic {
  return {
    id, name: `Name ${id} «è» 🙂`, slug: id, parentId: null, links: [], sessionKey: `topic:${id}`, color: "#000", icon: "x",
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", archived: false, ...extra,
  };
}

beforeAll(() => {
  process.env.HOME = home;
  rmSync(root, { recursive: true, force: true });
  for (const d of [home, state, project, worktree, bare]) mkdirSync(d, { recursive: true });
  put(join(home, ".agents/AGENTS.md"), "# Rules\nBe brief. 🙂\n");
  put(join(home, ".agents/skills/alpha/SKILL.md"), "---\nname: alpha\ndescription: does alpha\n---\nbody\n");
  put(join(project, ".claude/CLAUDE.md"), "\uFEFFproject rules è\n");
  put(join(project, "README.md"), "not in context");
  put(join(project, "AGENTS.md"), "x".repeat(50_001));
  put(join(project, ".cursorrules"), Buffer.from([0x61, 0xff, 0x62]) as unknown as string);
  put(join(project, "graphify-out/graph.json"), "{}");
  utimesSync(join(project, "graphify-out/graph.json"), new Date(Date.now() - 10 * 86_400_000), new Date(Date.now() - 10 * 86_400_000));
  for (const n of ["zeta", "Alpha", "_u", ".env", "b10", "b2", "é"]) put(join(bare, n), "");
  mkdirSync(join(bare, "sub"));
  put(join(root, "files/one.md"), "first file\n");
  put(join(state, "memory", "full.md"), "  remember this \uFEFF\n");

  dbPath = join(state, "data", "topics.db");
  mkdirSync(join(state, "data"), { recursive: true });
  db = migratedDatabase(dbPath);

  topics = [
    topic("full", {
      projectPath: project, systemPrompt: "You are è 🙂", model: "claude-opus-4-8",
      contextFiles: [join(root, "files/one.md"), join(root, "files/missing.md"), join(root, "files")],
      pinnedMessages: ["full-1", "full-3", "nope"],
    }),
    topic("off", { projectPath: project, disabledContextSources: ["template:AGENTS.md", "memory:topic", "user:CLAUDE.md", "synthetic:topic-switch-directory", "template:.cursorrules", "template:CLAUDE.md"] }),
    topic("bare", { projectPath: bare, mcpPolicy: "bridge-only" as any }),
    topic("tree", { projectPath: project + "/", worktreeId: "w1", model: "gpt-4o" }),
    topic("plain", {}),
    topic("goal", { model: "claude-haiku-4-5" }),
    topic("global", { systemPrompt: "coordinate", projectPath: project, disabledContextSources: ["prompt:system"] }),
  ];
  topics.push(topic("huge", { systemPrompt: "x".repeat(3_300_001) }));
  cwds = { full: project, off: project, bare, tree: worktree, global: project };

  const insertTopic = db.prepare(
    "INSERT INTO topics (id, name, slug, session_key, color, icon, created_at, updated_at, browser_state) VALUES (?, ?, ?, ?, '#000', 'x', '2026-01-01', '2026-01-01', ?)",
  );
  for (const t of topics) {
    insertTopic.run(t.id, t.name, t.slug, t.sessionKey, t.id === "plain" ? JSON.stringify({ contextId: "ctx-plain", url: "u" }) : t.id === "off" ? "{broken" : null);
  }
  insertTopic.run("abcdefgh-long", "long", "long", "topic:abcdefgh", null);
  topics.push(topic("abcdefgh-long", { sessionKey: "topic:abcdefgh" }));

  const insert = db.prepare(
    "INSERT INTO messages (id, session_key, role, content, partial, timestamp, sort_order, parent_id, branch_index) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)",
  );
  const thread = (id: string, rows: [string, string, number?][]) =>
    rows.forEach(([role, content, partial], i) =>
      insert.run(`${id}-${i}`, `topic:${id}`, role, content, partial ?? 0, "2026-01-01T00:00:00.000Z", i, i ? `${id}-${i - 1}` : null));
  thread("full", [
    ["user", "hello"], ["assistant", "  hi \u00a0"], ["user", "[Chat messages since your last reply - x]"],
    ["assistant", " \uFEFF "], ["assistant", "half", 1], ["user", "question è 🙂"], ["assistant", "answer"],
  ]);
  thread("goal", Array.from({ length: 130 }, (_, i) => [i % 2 ? "assistant" : "user", `m${i}`] as [string, string]));

  driver = startDriver({ ...process.env, HOME: home, NODE_ENV: "test" });
});

afterAll(() => {
  driver?.stop();
  db?.close();
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
});

// What the Rust side asks its ports for, as Bun's modules answered it.
const world = (extra: Record<string, unknown> = {}) => ({ topics, cwds, ...recorded.take("world"), ...extra });

const stamp = (envelope: any) => {
  if (envelope?.diagnostics) envelope.diagnostics.assembledAt = 0;
  return envelope;
};
// Compared as JSON text, key order included; a long one is held by its hash.
const held = (json: string) => (json.length > 2_000 ? `sha256:${new Bun.CryptoHasher("sha256").update(json).digest("hex")}` : json);
const same = (rust: unknown, key: string) => expect(held(JSON.stringify(rust))).toBe(recorded.take(key));

async function ok(op: string, args: unknown): Promise<any> {
  const answer = await driver.ask("context", op, args);
  if ("error" in answer) throw new Error(answer.error);
  return answer.ok;
}

const VARIANTS = [
  { providerName: "claude", providerStrategy: "history-aware" },
  { providerName: "claude-code", providerStrategy: "inline-system" },
  { providerName: "topics", providerStrategy: "inline-system" },
  { providerName: "topics", providerStrategy: "history-aware" },
  { providerName: "some-acp", providerStrategy: "inline-system" },
] as const;

describe("assemble and adapt", () => {
  const cases: [string, Record<string, unknown>][] = [];
  for (const id of ["full", "off", "bare", "tree", "plain", "goal", "global", "nobody"]) {
    const sessionKey = `topic:${id}`;
    cases.push([`${id} default`, { sessionKey }]);
    cases.push([`${id} send`, { sessionKey, includeLastUserInHistory: false, planMode: true, fastMode: true, userMessageOverride: { content: "now", messageId: "n" }, alsoInUserMessage: [`${id}-0`] }]);
    cases.push([`${id} lean`, { sessionKey, leanContext: true, historyLimit: 2, disabledSources: ["prompt:system"] }]);
  }
  cases.push(["override", { sessionKey: "topic:full", historyOverride: [{ id: "full-1", role: "assistant", content: "cut" }] }]);
  cases.push(["over the budget warning", { sessionKey: "topic:huge" }]);
  cases.push(["limit zero", { sessionKey: "topic:goal", historyLimit: 0 }]);

  for (const [name, args] of cases) {
    test(name, async () => {
      const registered = name.startsWith("global");
      if (registered) {
        // The registry rows of the one coordinator, only while this case runs.
        db.run("UPDATE topics SET provider = 'codex', project_path = NULL, worktree_id = NULL, parent_id = NULL WHERE id = 'global'");
        db.run("INSERT OR REPLACE INTO global_orchestrator_sessions (scope, topic_id, created_at, updated_at) VALUES ('global', 'global', 'a', 'a')");
      }
      const variants = VARIANTS.map((v) => ({ ...v }));
      const rust = await ok("assemble", {
        db: dbPath, args: { providerName: "claude", ...args }, adapt: variants,
        world: world(registered ? { registered: ["topic:global"], eligible: ["topic:global"] } : {}),
      });
      same(stamp(rust.envelope), `${name} envelope`);
      same(rust.messages, `${name} messages`);
      variants.forEach((_, i) => same(rust.payloads[i], `${name} payload ${i}`));
      if (registered) db.run("DELETE FROM global_orchestrator_sessions");
    });
  }

  test("dedup, withdrawal, built-ins, skills and the native split", async () => {
    // The envelope is Rust's own, held to Bun's first.
    const args = { sessionKey: "topic:full", providerName: "topics", providerStrategy: "inline-system", planMode: true };
    const base = (await ok("assemble", { db: dbPath, args, adapt: [], world: world() })).envelope;
    same(stamp(structuredClone(base)), "adapt base");
    let n = 0;
    const contents = ["plain words", "/compact", "  /model opus", "/tmp/x to check", "/alpha beta", " /alpha", "/opsx:propose"];
    for (const providerName of ["claude-code", "topics", "some-acp"]) {
      for (const content of contents) {
        for (const lean of [false, true]) {
          for (const pinned of [undefined, "old pinned"]) {
            const envelope = { ...structuredClone(base), providerName, userMessage: { content }, ...(lean ? { lean: true } : {}) };
            if (lean) envelope.systemBlocks = envelope.systemBlocks.slice(0, 1);
            // The slots Bun named for this envelope.
            const slots = recorded.take(`slots ${n}`);
            const alreadySent = [
              ...slots, { slot: "user-rules", hash: "stale" }, { slot: "plan-mode", hash: "x" }, { slot: "gone-slot", hash: "y" },
            ].filter((s, i, all) => all.findIndex((o) => o.slot === s.slot) === i);
            const commands = ["alpha", "opsx:propose", "compact"];
            const rust = await ok("adapt", { envelope, alreadySent, pinned, commands });
            same(rust, `adapt ${n++}`);
          }
        }
      }
    }
  });

  test("errors: unreadable history and unknown strategy", async () => {
    const empty = join(root, "empty.db");
    new Database(empty).close();
    const rust = await driver.ask("context", "assemble", { db: empty, args: { sessionKey: "topic:full" }, world: world() });
    expect("error" in rust && rust.error).toContain(recorded.take("unreadable history"));

    const plain = (await ok("assemble", { db: dbPath, args: { sessionKey: "topic:plain", providerName: "x" }, adapt: [], world: world() })).envelope;
    const bad = { ...plain, providerStrategy: "other" };
    expect("error" in (await driver.ask("context", "adapt", { envelope: bad }))).toBe(recorded.take("unknown strategy throws"));
  });

  test("a failing goal query only drops the goal blocks", async () => {
    const rust = await ok("assemble", { db: dbPath, args: { sessionKey: "topic:plain", providerName: "x" }, world: world({ goalsFail: true }) });
    same(stamp(rust.envelope), "no goals");
  });

  test("the memory index cap", async () => {
    for (const content of ["", "a\nb", "l\n".repeat(200), "l\n".repeat(201), "è".repeat(13_000) + "\nx", `${"y".repeat(24_999)}\nz`]) {
      same(await ok("cap", { content, path: "/m/MEMORY.md" }), `cap ${content.length} ${content.slice(0, 8)}`);
    }
  });
});

describe("a chat turn", () => {
  const base = { sessionKey: "topic:full", hasTopic: true, content: "now", lastUserMessageId: "n", carried: ["full-6"], messages: [] as any[] };
  const turns = [
    { ...base },
    { ...base, bodyLean: true, planMode: true, bodyFastMode: true },
    { ...base, sessionKey: "topic:plain", bodyLean: true, carried: [] },
    { ...base, hasTopic: false, messages: [{ role: "system", content: "s" }, { role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "c" }] },
  ];
  turns.forEach((turn, i) => {
    test(`turn ${i}`, async () => {
      const rust = await ok("turn", { db: dbPath, turn, world: world() });
      same(stamp(rust.envelope), `turn ${i} envelope`);
      same(rust.finalMessages, `turn ${i} messages`);
    });
  });
});

describe("the topic of a browser context", () => {
  for (const contextId of ["full", "ctx-plain", "abcdefgh", "abcdefg", "unknown!", "", "topic-12"]) {
    test(`resolve ${JSON.stringify(contextId)}`, async () => {
      same(await ok("resolve", { db: dbPath, contextId, world: world() }), `resolve ${contextId}`);
    });
  }

  test("a navigation is recorded on the owner, and nowhere for a stranger", async () => {
    const zero = (rows: [string, any][]) => rows.map(([id, s]) => [id, { ...s, lastActiveAt: 0 }]);
    for (const contextId of ["ctx-plain", "stranger"]) {
      const rust = await ok("navigate", { db: dbPath, contextId, url: "http://x", viewport: { width: 2, height: 3 }, world: world() });
      same(zero(rust), `navigate ${contextId}`);
    }
  });
});

describe("the in-memory states", () => {
  test("inline memory: scopes, compaction, correction, rekey, rollback", async () => {
    const slots = (rules: string, template = "t") => [{ slot: "user-rules", hash: rules }, { slot: "template", hash: template }, { slot: "project-files", hash: "p" }];
    const s0 = recorded.take("scope s0");
    const s1 = recorded.take("scope s1");
    const s2 = recorded.take("scope s2");
    const steps: any[] = [
      { do: "scope", session: null, count: 0 }, { do: "scope", session: "id", count: 1, epoch: 2 }, { do: "hash", text: "è 🙂" },
      { do: "mark", key: "k", scope: s0, slots: slots("a") }, { do: "rekey", key: "k", from: s0, to: s1 }, { do: "sent", key: "k", scope: s1 },
      { do: "rekey", key: "k", from: s0, to: "id#0@2" }, { do: "sent", key: "k", scope: "id#0@2" },
      { do: "mark", key: "k", scope: "id#0@2", slots: slots("a"), pinned: "PIN" }, { do: "mark", key: "k", scope: "id#0@2", slots: slots("b", "u"), pinned: "PIN" },
      { do: "sent", key: "k", scope: s2 }, { do: "pinned", key: "k", scope: s2 }, { do: "pinned", key: "k", scope: "id#1@3" }, { do: "sent", key: "k", scope: "other#0" },
      { do: "rekey", key: "k", from: "id#0@2", to: s2 }, { do: "sent", key: "k", scope: "id#0@2" },
      { do: "mark", key: "k", scope: s2, slots: slots("c"), pinned: "NEW" }, { do: "pinned", key: "k", scope: s2 }, { do: "rollback" }, { do: "sent", key: "k", scope: s2 }, { do: "pinned", key: "k", scope: s2 },
      { do: "mark", key: "c", scope: "old#0", slots: slots("a") }, { do: "rekey", key: "c", from: "old#0", to: "new#0" }, { do: "sent", key: "c", scope: "new#0" },
      { do: "rekey", key: "c", from: "old#0", to: s0 }, { do: "sent", key: "c", scope: s0 },
      ...Array.from({ length: 260 }, (_, i) => ({ do: "mark", key: `n${i}`, scope: s0, slots: slots("z") })),
      { do: "sent", key: "k", scope: s2 }, { do: "sent", key: "n0", scope: s0 }, { do: "sent", key: "n259", scope: s0 },
    ];
    same(await ok("states", { steps }), "inline memory");
  });

  test("snapshot ring and tool sizes", async () => {
    const e = (await ok("assemble", { db: dbPath, args: { sessionKey: "topic:plain", providerName: "x" }, adapt: [], world: world() })).envelope;
    const envelope = (topicId: string, at: number) => ({ ...e, topicId, diagnostics: { ...e.diagnostics, assembledAt: at } });
    const steps: any[] = [
      { do: "latest" }, ...[1, 2, 3, 4, 5, 6].map((i) => ({ do: "push", envelope: envelope("a", i) })), { do: "push", envelope: envelope("", 99) },
      { do: "push", envelope: envelope("b", 6) }, { do: "get", topic: "a" }, { do: "get", topic: "none" }, { do: "latest" },
      { do: "clear", topic: "a" }, { do: "clear", topic: "a" }, { do: "push", envelope: envelope("c", 7) }, { do: "clear", topic: "" }, { do: "latest" },
      { do: "toolsSize", topic: "a" }, { do: "tools", topic: "a", tools: [{ name: "è🙂", n: 1.5 }] }, { do: "toolsSize", topic: "a" }, { do: "tools", topic: "a", tools: [] }, { do: "toolsSize", topic: "a" },
    ];
    same(await ok("states", { steps }), "snapshot ring");
  });
});
