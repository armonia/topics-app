/**
 * The context area in Rust against Bun's own functions, on the same database
 * rows and the same files. The ports of the Rust side answer with what Bun's
 * modules answered, so only the translated code is compared.
 *
 *   cargo build --release --manifest-path native/server-prompt/Cargo.toml
 *   bun test ./native/server-prompt/parity/
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { createAppStatements } from "../../../server/app-context/app-statements";
import { createMessageThreadReads } from "../../../server/app-context/message-thread-reads";
import { resolveContextTopic, createNavigatePersister } from "../../../server/boot/resolve-context-topic";
import { adaptEnvelope, composeSystemMessages } from "../../../server/context/adapt";
import { assembleTopicContext, capMemoryIndex } from "../../../server/context/assemble";
import * as inline from "../../../server/context/inline-sent-state";
import * as snapshots from "../../../server/context/snapshots";
import { initDatabase, closeDatabase } from "../../../scripts/lib/db/db";
import { TOPIC_MEMORY, instanceEntryPath } from "../../../scripts/lib/instance-files";
import { nativeWorkingDir, readClaudeMemoryIndex, readUserRulesSource, skillsBlock } from "../../../server/lib/native-parity";
import { skillDirs } from "../../../server/lib/slash-command-source";
import { languageDirective } from "../../../server/lib/topics-agent-prompt";
import { assembleTurnContext } from "../../../server/routes/chat-context";
import { getActiveGoal, goalContextContent, goalToolsHintContent, replaceSteps, setGoal } from "../../../server/services/goals";
import { askOpenQuestion, listOpenQuestions, openQuestionsContextContent } from "../../../server/services/open-questions";
import { declaredWindowForModel } from "../../../scripts/lib/usage/declared-windows";
import type { Topic } from "../../../server/types";
import { startDriver } from "./run";
import { evidenceFolderOfChat } from "../../../server/services/chat-evidence";

const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-context-")));
const home = join(root, "home");
const state = join(root, "state");
const project = join(root, "project");
const worktree = join(root, "worktree");
const bare = join(root, "bare");
const previousHome = process.env.HOME;
let db: Database;
let dbPath: string;
let driver: ReturnType<typeof startDriver>;
let loadLocalMessages: any;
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
  } as Topic;
}

beforeAll(() => {
  process.env.HOME = home;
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
  put(instanceEntryPath(TOPIC_MEMORY, { stateDir: state }) + "/full.md", "  remember this \uFEFF\n");

  db = initDatabase(join(import.meta.dir, "../../.."), state);
  dbPath = db.filename;
  const reads = createMessageThreadReads({ MESSAGES_DIR: join(state, "messages"), db, stmts: createAppStatements({ db }).stmts });
  loadLocalMessages = reads.loadLocalMessages;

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

  const goal = setGoal(db, { topicId: "goal", content: "ship it" });
  replaceSteps(db, goal.id, [{ content: "a", status: "completed" }, { content: "b", status: "in_progress" }, { content: "c", status: "pending" }]);

  askOpenQuestion(db, { topicId: "goal", question: "Ship the release today?", options: [{ label: "yes", recommended: true }, { label: "no" }] });

  driver = startDriver({ ...process.env, HOME: home, NODE_ENV: "test" });
});

afterAll(() => {
  driver?.stop();
  closeDatabase();
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
});

function world(extra: Record<string, unknown> = {}) {
  const goals: Record<string, string> = {};
  for (const t of topics) {
    const content = goalContextContent(getActiveGoal(db, t.id));
    if (content) goals[t.id] = content;
  }
  const openQuestions: Record<string, string> = {};
  for (const t of topics) {
    const content = openQuestionsContextContent(listOpenQuestions(db, t.id));
    if (content) openQuestions[t.id] = content;
  }
  const nativeCwd = nativeWorkingDir(null);
  return {
    topics, cwds, goals, openQuestions,
    goalHint: goalToolsHintContent(),
    language: languageDirective(),
    nativeCwd,
    memoryIndex: readClaudeMemoryIndex(nativeWorkingDir(project)),
    userRules: readUserRulesSource(),
    skills: skillsBlock(),
    skillDir: skillDirs()[0],
    memoryDir: instanceEntryPath(TOPIC_MEMORY, { stateDir: state }),
    declared: Object.fromEntries(topics.flatMap((t) => (t.model && declaredWindowForModel(t.model) ? [[t.model, declaredWindowForModel(t.model)]] : []))),
    home: homedir(),
    evidenceDirs: Object.fromEntries(topics.map((t) => [t.id, evidenceFolderOfChat(db, t)])),
    ...extra,
  };
}

function appContext() {
  return {
    db, STATE_DIR: state, loadLocalMessages,
    getTopicBySessionKey: (k: string) => topics.find((t) => t.sessionKey === k) ?? null,
    getTopicById: (id: string) => topics.find((t) => t.id === id) ?? null,
    resolveTopicCwd: (t: Topic) => cwds[t.id] ?? null,
  } as any;
}

const stamp = (envelope: any) => {
  if (envelope?.diagnostics) envelope.diagnostics.assembledAt = 0;
  return envelope;
};
const same = (rust: unknown, bun: unknown) => expect(JSON.stringify(rust)).toBe(JSON.stringify(bun));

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
      const bun = assembleTopicContext(appContext(), { providerName: "claude", ...args } as any);
      same(stamp(rust.envelope), stamp(structuredClone(bun)));
      same(rust.messages, composeSystemMessages(bun.systemBlocks));
      variants.forEach((v, i) => same(rust.payloads[i], adaptEnvelope({ ...bun, ...v })));
      if (registered) db.run("DELETE FROM global_orchestrator_sessions");
    });
  }

  test("dedup, withdrawal, built-ins, skills and the native split", async () => {
    const base = assembleTopicContext(appContext(), { sessionKey: "topic:full", providerName: "topics", providerStrategy: "inline-system", planMode: true });
    const contents = ["plain words", "/compact", "  /model opus", "/tmp/x to check", "/alpha beta", " /alpha", "/opsx:propose"];
    for (const providerName of ["claude-code", "topics", "some-acp"]) {
      for (const content of contents) {
        for (const lean of [false, true]) {
          for (const pinned of [undefined, "old pinned"]) {
            const envelope = { ...structuredClone(base), providerName, userMessage: { content }, ...(lean ? { lean: true } : {}) };
            if (lean) envelope.systemBlocks = envelope.systemBlocks.slice(0, 1);
            const first = adaptEnvelope(envelope);
            const alreadySent = [
              ...(first.inlineSlots ?? []).slice(0, 3), { slot: "user-rules", hash: "stale" }, { slot: "plan-mode", hash: "x" }, { slot: "gone-slot", hash: "y" },
            ].filter((s, i, all) => all.findIndex((o) => o.slot === s.slot) === i);
            const commands = ["alpha", "opsx:propose", "compact"];
            const rust = await ok("adapt", { envelope, alreadySent, pinned, commands });
            same(rust, adaptEnvelope(envelope, { alreadySent: new Map(alreadySent.map((s) => [s.slot, s.hash])), pinnedContext: pinned, isSlashCommand: (n) => commands.includes(n) }));
          }
        }
      }
    }
  });

  test("errors: unreadable history and unknown strategy", async () => {
    const empty = join(root, "empty.db");
    new Database(empty).close();
    const rust = await driver.ask("context", "assemble", { db: empty, args: { sessionKey: "topic:full" }, world: world() });
    expect("error" in rust && rust.error).toContain("no such table: messages");
    const broken = { ...appContext(), loadLocalMessages: () => { throw new Error("no such table: messages"); } };
    expect(() => assembleTopicContext(broken, { sessionKey: "topic:full", providerName: "x" })).toThrow("no such table: messages");

    const envelope = assembleTopicContext(appContext(), { sessionKey: "topic:plain", providerName: "x" });
    const bad = { ...envelope, providerStrategy: "other" as any };
    expect(() => adaptEnvelope(bad)).toThrow();
    expect("error" in (await driver.ask("context", "adapt", { envelope: bad }))).toBe(true);
  });

  test("a failing goal query only drops the goal blocks", async () => {
    const rust = await ok("assemble", { db: dbPath, args: { sessionKey: "topic:plain", providerName: "x" }, world: world({ goalsFail: true }) });
    const noGoals = new Database(":memory:");
    const bun = assembleTopicContext({ ...appContext(), db: noGoals, loadLocalMessages: () => [] }, { sessionKey: "topic:plain", providerName: "x" });
    same(stamp(rust.envelope), stamp(bun));
  });

  test("the memory index cap", async () => {
    for (const content of ["", "a\nb", "l\n".repeat(200), "l\n".repeat(201), "è".repeat(13_000) + "\nx", `${"y".repeat(24_999)}\nz`]) {
      expect(await ok("cap", { content, path: "/m/MEMORY.md" })).toBe(capMemoryIndex(content, "/m/MEMORY.md"));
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
      const scope: any = {
        body: { fastMode: turn.bodyFastMode === true, contextMode: turn.bodyLean ? "lean" : undefined },
        carried: turn.carried.map((rowId) => ({ rowId })), ctx: appContext(), lastUserMsg: { id: turn.lastUserMessageId },
        matchedTopic: turn.hasTopic ? topics.find((t) => t.sessionKey === turn.sessionKey) : null,
        messages: turn.messages, planMode: turn.planMode === true, sessionKey: turn.sessionKey, turnUserContent: turn.content,
      };
      assembleTurnContext(scope);
      same(stamp(rust.envelope), stamp(scope.envelope));
      same(rust.finalMessages, scope.finalMessages);
    });
  });
});

describe("the topic of a browser context", () => {
  for (const contextId of ["full", "ctx-plain", "abcdefgh", "abcdefg", "unknown!", "", "topic-12"]) {
    test(`resolve ${JSON.stringify(contextId)}`, async () => {
      const deps = { db, getTopicById: appContext().getTopicById, getTopicBySessionKey: appContext().getTopicBySessionKey };
      expect(await ok("resolve", { db: dbPath, contextId, world: world() })).toBe(resolveContextTopic(deps, contextId)?.id ?? null);
    });
  }

  test("a navigation is recorded on the owner, and nowhere for a stranger", async () => {
    for (const contextId of ["ctx-plain", "stranger"]) {
      const written: [string, any][] = [];
      createNavigatePersister({ db, ctx: { ...appContext(), setTopicBrowserState: (id: string, s: unknown) => written.push([id, s]) } })(contextId, "http://x", { width: 2, height: 3 });
      const rust = await ok("navigate", { db: dbPath, contextId, url: "http://x", viewport: { width: 2, height: 3 }, world: world() });
      const zero = (rows: [string, any][]) => rows.map(([id, s]) => [id, { ...s, lastActiveAt: 0 }]);
      same(zero(rust), zero(written));
    }
  });
});

describe("the in-memory states", () => {
  test("inline memory: scopes, compaction, correction, rekey, rollback", async () => {
    inline.__clearInlineSentStateForTests();
    const slots = (rules: string, template = "t") => [{ slot: "user-rules", hash: rules }, { slot: "template", hash: template }, { slot: "project-files", hash: "p" }];
    const s0 = inline.inlineScope(null, 0);
    const s1 = inline.inlineScope("id", 0, 2);
    const s2 = inline.inlineScope("id", 1, 2);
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
    const rollbacks: (() => void)[] = [];
    const pairs = (m: ReadonlyMap<string, string>) => [...m].map(([slot, hash]) => ({ slot, hash }));
    const bun = steps.map((s) => {
      switch (s.do) {
        case "scope": return inline.inlineScope(s.session, s.count, s.epoch);
        case "hash": return inline.hashSlot(s.text);
        case "sent": return pairs(inline.getInlineSentState(s.key, s.scope));
        case "pinned": return inline.getPinnedContext(s.key, s.scope) ?? null;
        case "mark": rollbacks.push(inline.markInlineSent(s.key, s.scope, s.slots, s.pinned)); return null;
        case "rollback": rollbacks.pop()!(); return null;
        default: inline.rekeyInlineSent(s.key, s.from, s.to); return null;
      }
    });
    same(await ok("states", { steps }), bun);
  });

  test("snapshot ring and tool sizes", async () => {
    snapshots.clearSnapshots();
    const envelope = (topicId: string, at: number) => {
      const e = assembleTopicContext(appContext(), { sessionKey: "topic:plain", providerName: "x" });
      return { ...e, topicId, diagnostics: { ...e.diagnostics, assembledAt: at } };
    };
    const steps: any[] = [
      { do: "latest" }, ...[1, 2, 3, 4, 5, 6].map((i) => ({ do: "push", envelope: envelope("a", i) })), { do: "push", envelope: envelope("", 99) },
      { do: "push", envelope: envelope("b", 6) }, { do: "get", topic: "a" }, { do: "get", topic: "none" }, { do: "latest" },
      { do: "clear", topic: "a" }, { do: "clear", topic: "a" }, { do: "push", envelope: envelope("c", 7) }, { do: "clear", topic: "" }, { do: "latest" },
      { do: "toolsSize", topic: "a" }, { do: "tools", topic: "a", tools: [{ name: "è🙂", n: 1.5 }] }, { do: "toolsSize", topic: "a" }, { do: "tools", topic: "a", tools: [] }, { do: "toolsSize", topic: "a" },
    ];
    const bun = steps.map((s) => {
      switch (s.do) {
        case "push": snapshots.pushSnapshot(structuredClone(s.envelope)); return null;
        case "get": return snapshots.getSnapshots(s.topic);
        case "latest": return snapshots.latestSnapshot();
        case "clear": return snapshots.clearSnapshots(s.topic);
        case "tools": snapshots.recordTurnTools(s.topic, s.tools); return null;
        default: return snapshots.turnToolsSize(s.topic);
      }
    });
    same(await ok("states", { steps }), bun);
  });
});
