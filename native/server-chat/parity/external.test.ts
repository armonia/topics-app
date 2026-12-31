/**
 * The `external` modules of the Rust chat crate against the Bun code, on the
 * same inputs.
 *
 *   cargo build --release --manifest-path native/server-chat/Cargo.toml
 *   bun test ./native/server-chat/parity/external.test.ts
 *
 * @covers RUSTSRV-01
 */
import { encodeCol } from "../../../shared/message-blob";
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as fork from "../../../server/lib/chat-fork";
import * as forkStore from "../../../server/lib/chat-fork-store";
import * as move from "../../../server/lib/chat-move";
import * as tools from "../../../server/lib/chat-tools";
import * as origin from "../../../server/lib/chat-turn-origin";
import { deriveClaudeSessionTitle } from "../../../server/lib/claude-transcript-title";
import { scanJcodeSessions } from "../../../server/lib/external-jcode-sessions";
import { scanAllExternalSessions } from "../../../server/lib/external-sessions-registry";
import { deriveOpencodeSessionTitle, discoverOpencodeSessionId } from "../../../server/lib/opencode-session";
import { referencedSessionIdsIn, scanOrphanSessions } from "../../../server/lib/orphan-sessions";
import { walkActiveThread } from "../../../server/lib/thread-skeleton";
import * as changes from "../../../server/lib/topic-changes";
import { anyLiveClientChat, isClientChat } from "../../../server/lib/client-chat";
import { gitDiffStat } from "../../../server/lib/git-diff-stat";
import { defaultRunGit } from "../../../server/services/own-commits";
import { resolveTaskDiffRange, revsOfRange } from "../../../server/services/task-diff-range";
import { parseHubBudgets, setHubBudgetSnapshotForTests } from "../../../server/usage/hub-project-budget";
import { closeDatabase, initDatabase } from "../../../server/db";
import { findForkContinuation } from "../../../server/lib/transcript-fork";
import { filesToCompress, readTranscriptJsonl, transcriptCompressDays } from "../../../server/lib/transcript-retention";
import { chatIsOpenInAWindow } from "../../../server/lib/watched-chat";
import { archiveTopicFully, reopenTopicFully } from "../../../server/services/archive-topic";
import { bridgeIdsOfTopic, resetBridgeTopicMapCacheForTests, sessionKeyOfBridgeThread } from "../../../server/services/bridge-topic-map";
import { createExternalSessionsService } from "../../../server/services/external-sessions";
import * as finished from "../../../server/services/finished-session-archive";
import { cardRequestSources, createChatRequestAudit } from "../../../server/services/request-audit";
import { compareLongCommands, compareSteeredChats } from "./steered-chats";
import { withPersonAsks } from "../../../server/lib/verbatim-asks";
import { parsePhrases, readClosePhrase } from "../../../shared/close-phrase";
import { purgeTopicBrowserState } from "../../../server/services/topic-browser-teardown";
import { chatFind } from "../../../shared/chat-find";
import { forkModeFor, isSideQuestionTopicId } from "../../../shared/chat-fork";
import { startDriver } from "./driver";
import { gitEnv } from "../../../tests/setup/bun-test-preload";

const root = realpathSync(mkdtempSync(join(tmpdir(), "chat-external-")));
/** A database with every migration of Bun applied, copied per case. */
let template = "";
function migratedDatabase(path: string) {
  if (!template) {
    const db = initDatabase(join(import.meta.dir, "../../.."), join(root, "template"));
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    template = db.filename;
    closeDatabase();
  }
  copyFileSync(template, path);
  return new Database(path);
}
const driver = startDriver();
const rust = <T = any>(op: string, args: unknown) => driver.call<T>(op, args);
/** What JSON keeps of a Bun value. */
const json = <T>(value: T): T => (value === undefined ? (null as T) : JSON.parse(JSON.stringify(value)));
let serial = 0;
const fresh = (name: string) => {
  const dir = join(root, `${name}-${serial++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

afterAll(() => {
  driver.stop();
  rmSync(root, { recursive: true, force: true });
});

async function errorOf(run: () => unknown): Promise<boolean> {
  try {
    await run();
    return false;
  } catch {
    return true;
  }
}

describe("find in one chat", () => {
  const messages = [
    { id: "1", content: "aaaa AAA 👩‍💻aa", thinking: "Aa" },
    { id: "2", blocks: [{ kind: "text", text: "è È İstanbul istanbul" }, { kind: "thinking", text: "needle 𝔘needle" }, { kind: "error", text: "needle" }, { kind: "woken" },
      { kind: "tool", toolCall: { id: "t1", detail: { type: "shell", command: "needle", "2": "needle two", "1": "one needle", nested: [{ x: "needle" }] }, error: "needle!" } },
      { kind: "tool", toolCall: { id: "t2", args: { q: "needle", n: 3 }, result: "a needle" } }, { kind: "tool" }] },
    { id: "3", blocks: [], content: "needle", toolCalls: [{ id: "t3", args: null, result: "needle" }] },
  ];
  for (const [query, matchCase, maxHits] of [["aa", false, 5000], ["AA", true, 5000], ["needle", false, 3], ["needle", true, 5000], ["istanbul", false, 5000], ["è", false, 5000], ["", false, 5000], ["shell", false, 5000]] as const) {
    test(`${query}/${matchCase}/${maxHits}`, async () => {
      expect(await rust("find", { messages, query, matchCase, maxHits })).toEqual(json(chatFind(messages as any, query, { matchCase, maxHits })));
    });
  }
});

describe("fork", () => {
  const direct = ["openrouter:", "ollama:"];
  test("fork modes", async () => {
    for (const name of [null, "", "claude-code", "claude-code-team", "codex", "topics", "topics:x", "claude", "openai", "opencode", "jcode", "nothing"]) {
      for (const id of ["side-question-1", "abc"]) {
        expect(await rust("forkMode", { name, id, direct: [] })).toEqual([forkModeFor(name), isSideQuestionTopicId(id)]);
      }
    }
    expect(direct.length).toBe(2);
  });

  const thread = [
    { id: "a", role: "user", content: "q" },
    { id: "b", role: "assistant", content: "answer one\nMEDIA:/a.png\nMEDIA:/b.png\n", costCents: 3, usagePromptTokens: 1, model: "m", parentId: "a", branchIndex: 0, cacheReadTokens: 2 },
    { id: "c", role: "assistant", content: "stop", blocks: [{ kind: "machine-stop" }] },
    { id: "d", role: "assistant", content: "notice", blocks: [{ kind: "background-notice" }] },
    { id: "e", role: "assistant", content: "half", partial: true },
  ];
  test("point, copy and blockers", async () => {
    for (let n = 0; n <= thread.length; n++) {
      const rows = thread.slice(0, n);
      expect(await rust("forkPoint", { thread: rows })).toBe(fork.forkPointIndex(rows as any));
    }
    const strip = (rows: any[]) => rows.map((r, i) => ({ ...r, id: `#${i}`, parentId: r.parentId === null ? null : "#" }));
    expect(strip(await rust("copyThread", { rows: thread }))).toEqual(strip(json(fork.copyThreadForFork(thread as any))));
    const copied = await rust<any[]>("copyThread", { rows: thread });
    expect(copied[1].parentId).toBe(copied[0].id);
    expect(Object.keys(copied[1])).toEqual(Object.keys(fork.copyThreadForFork(thread as any)[1]!));
    const transcripts = [undefined, { last: null }, { last: { uuid: "u", text: "one" } }, { last: { uuid: "u", text: "one\nMEDIA:/x" } }, { last: { uuid: "u", text: "other" } }, { last: { uuid: "u", text: "  " } }];
    for (const rows of [thread.slice(0, 2), thread.slice(0, 3), [thread[0], thread[1], thread[3]], [{ ...thread[1], branchIndex: 1 }]]) {
      const point = Math.max(0, fork.forkPointIndex(rows as any));
      for (const transcript of transcripts) {
        expect(await rust("forkBlocker", { thread: rows, point, transcript })).toBe(fork.cliForkBlocker(rows as any, point, transcript as any));
      }
    }
  });

  const lines = [
    { type: "assistant", uuid: "1", message: { content: [{ type: "text", text: "first " }, { type: "tool_use" }, { type: "text", text: "part" }], stop_reason: "end_turn" } },
    { type: "assistant", uuid: "2", isSidechain: true, message: { content: "side", stop_reason: "end_turn" } },
    { type: "assistant", uuid: "3", message: { content: "plain answer\nMEDIA:/m", stop_reason: "end_turn" } },
    { type: "user", uuid: "4", message: { content: "x" } },
    { type: "assistant", uuid: "5", message: { content: [{ type: "tool_use" }], stop_reason: "tool_use" } },
  ].map((l) => JSON.stringify(l));
  test("transcript answers, a null line included", async () => {
    for (const jsonl of ["", lines.join("\n"), lines.slice(0, 2).join("\n"), `${lines.join("\n")}\n{"type":`, `${lines[0]}\nnull`, `null\n${lines[0]}`, "5\n\"x\"\n[]"]) {
      for (const [op, args, bun] of [
        ["lastMain", { jsonl }, () => fork.lastMainAssistant(jsonl)],
        ["mainForText", { jsonl, text: "before plain answer\nMEDIA:/z" }, () => fork.mainAssistantForText(jsonl, "before plain answer\nMEDIA:/z")],
        ["mainForText", { jsonl, text: "first part" }, () => fork.mainAssistantForText(jsonl, "first part")],
        ["mainForText", { jsonl, text: "   " }, () => fork.mainAssistantForText(jsonl, "   ")],
      ] as const) {
        if (await errorOf(bun)) expect(await errorOf(() => rust(op, args))).toBe(true);
        else expect(await rust(op, args)).toEqual(json(bun()));
      }
    }
  });

  test("fork start", async () => {
    const base = { runtime: "claude-cli", parentRef: "p", parentAt: "at", branchRef: "b" };
    for (const o of [null, base, { ...base, runtime: "codex-cli" }, { ...base, parentRef: null }, { ...base, parentAt: "" }, { ...base, branchRef: "z" }]) {
      for (const exists of [true, false]) expect(await rust("forkStart", { origin: o, id: "b", exists })).toEqual(json(fork.forkStartFor(o, "b", exists)));
    }
  });

  test("chat_forks rows", async () => {
    const make = () => {
      const path = join(fresh("forks"), "t.db");
      const db = new Database(path);
      db.run("CREATE TABLE topics (session_key TEXT PRIMARY KEY)");
      db.run("INSERT INTO topics VALUES ('s')");
      db.run(readFileSync(join(import.meta.dir, "../../../server/db/migrations/20260928203249-chat-forks.sql"), "utf8"));
      return { path, db };
    };
    const a = make();
    const b = make();
    const row = { sessionKey: "s", parentTopicId: "p", parentName: "n", forkPointMessageId: "m", runtime: "claude-cli" as const, parentRef: "ref", parentAt: "at", branchRef: "br", createdAt: "now" };
    const bunState = () => ({ origin: forkStore.readForkOrigin(a.db, "s"), pending: [...forkStore.pendingForkSessions(a.db)].sort() });
    forkStore.insertChatFork(a.db, row);
    expect(await rust("forkStore", { db: b.path, sessionKey: "s", insert: row })).toEqual(bunState());
    // A second row for the same session is refused by both.
    expect(await errorOf(() => forkStore.insertChatFork(a.db, row))).toBe(await errorOf(() => rust("forkStore", { db: b.path, sessionKey: "s", insert: row })));
    forkStore.consumeFork(a.db, "s");
    expect(await rust("forkStore", { db: b.path, sessionKey: "s", consume: true })).toEqual(bunState());
  });
});

describe("tool limits", () => {
  test("lists, the missing table and a broken one", async () => {
    const path = join(fresh("tools"), "t.db");
    const db = new Database(path);
    const both = async (sessionKey: string) => {
      const bun = () => ({ tools: tools.readChatTools(db, sessionKey), keys: [...tools.limitedChatKeys(db)].sort() });
      if (await errorOf(bun)) return expect(await errorOf(() => rust("chatTools", { db: path, sessionKey }))).toBe(true);
      expect(await rust("chatTools", { db: path, sessionKey })).toEqual(bun());
    };
    await both("a");
    expect(await rust("chatTools", { sessionKey: "a" })).toEqual({ tools: tools.readChatTools(null, "a"), keys: [] });
    db.run("CREATE TABLE chat_tool_limits (session_key TEXT PRIMARY KEY, tools TEXT, created_at TEXT)");
    await rust("chatTools", { db: path, sessionKey: "a", insert: ["read", "è \"x\""] });
    expect((db.query("SELECT tools FROM chat_tool_limits").get() as any).tools).toBe(JSON.stringify(["read", "è \"x\""]));
    db.run("INSERT INTO chat_tool_limits VALUES ('b', 'not json', ''), ('c', '{\"a\":1}', ''), ('d', '[1,\"z\",null]', '')");
    for (const key of ["a", "b", "c", "d", "none"]) await both(key);
    db.run("DROP TABLE chat_tool_limits");
    db.run("CREATE TABLE chat_tool_limits (other TEXT)");
    await both("a");
  });
  test("requested", async () => {
    for (const raw of [undefined, null, [], ["a"], ["a", " "], ["a", 1], "a", {}]) {
      const bun = tools.requestedChatTools(raw);
      expect(await rust("requestedTools", raw === undefined ? {} : { raw })).toEqual(bun === undefined ? { invalid: true } : { tools: bun });
    }
  });
});

describe("turn origin", () => {
  const bodies: Array<Record<string, unknown>> = [
    {}, { hookNudge: 1 }, { goalNudge: 2 }, { goalNudge: 0 }, { hookNudge: "1" }, { processExit: {} }, { subagentResults: [] }, { subagentResults: [1] }, { cardOutcome: true },
    { scheduledJob: "x" }, { scheduledJob: "" }, { origin: "automation" }, { origin: "automation", originSource: "scheduled-job" }, { origin: "automation", originSource: "agent-spawn" },
    { sender: { kind: "person" } }, { sender: "person" }, { sender: null },
  ];
  test("every combination", async () => {
    for (const body of bodies) for (const internal of [false, true]) for (const sentByAgent of [false, true]) for (const channelSender of [false, true]) {
      expect(await rust("origin", { body, internal, sentByAgent, channelSender })).toEqual({
        origin: origin.chatTurnOrigin({ internal, sentByAgent, channelSender, body }),
        machine: origin.isMachineBody(body), person: origin.isPersonSender(body), wake: origin.isAutomaticWake(body), nudge: origin.isNudge(body),
      });
    }
  });
  test("a steered row and the turns it makes attended", async () => {
    const top = () => ({ unattended: true, messageId: "m2", shadowed: { unattended: true, messageId: "m1", shadowed: { messageId: "m0" } } });
    for (const into of [null, "m1", "m2", "zz", ""]) for (const replay of [undefined, {}, { fromAgent: true }, { fromAgent: 1 }]) {
      const bun = top();
      origin.attendedBySteer(bun as any, { into, replay });
      expect(await rust("steered", { top: top(), into, replay })).toEqual({ mark: json(origin.steeredMark({ into, replay })), top: bun });
      const route = { from: { kind: "chat" as const, id: "a", name: "A" }, to: { kind: "chat" as const, id: "b", name: "B" } };
      expect((await rust("steered", { top: top(), into, replay, route })).mark).toEqual(json(origin.steeredMark({ into, replay, route })));
    }
  });
});

describe("move a chat", () => {
  const migrations = join(import.meta.dir, "../../../server/db/migrations");
  const sql = (name: string) => readFileSync(join(migrations, name), "utf8");
  const topic = (id: string, over: Record<string, unknown> = {}) => ({ id, sessionKey: `topic:${id}`, name: id.toUpperCase(), archived: false, projectPath: "/p", subagentOf: "x", ...over });
  const scenario = () => ({
    topics: [topic("a"), topic("b"), topic("c"), topic("z", { archived: true }), topic("g"), topic("free", { projectPath: undefined })],
    rows: [
      { id: "row-b", sessionKey: "topic:b", parent: "topic:a", state: "retired", pending: 0 },
      { id: "row-c", sessionKey: "topic:c", parent: "topic:b", state: "running", pending: 0 },
      { id: "row-free", sessionKey: "topic:free", parent: "topic:a", state: "retired", pending: 1 },
    ],
  });
  const person = { kind: "person", label: "me" };
  const agent = (key: string) => ({ kind: "agent", sessionKey: key });
  const cases: Array<[string, string, any, any, string?]> = [
    ["unknown", "nope", { parent: null }, person], ["no destination", "a", {}, person], ["coordinator", "g", { parent: null }, person],
    ["own parent", "a", { parent: "a" }, person], ["circular", "a", { parent: "topic:c" }, person], ["parent missing", "a", { parent: "q" }, person],
    ["parent archived", "a", { parent: "z" }, person], ["at work", "c", { parent: null }, person], ["results pending", "free", { parent: null }, person],
    ["adopt", "a", { parent: "free" }, person], ["reparent", "b", { parent: "free" }, person], ["detach", "b", { parent: null }, person],
    ["same parent", "b", { parent: "a" }, person], ["project", "b", { projectPath: "/q" }, person], ["leave project", "a", { projectPath: null }, person],
    ["agent foreign", "a", { parent: null }, agent("topic:b")], ["agent outside", "c", { parent: "free" }, agent("topic:b")],
    ["agent own", "b", { parent: "topic:a" }, agent("topic:a")], ["agent granted", "a", { parent: "free" }, agent("topic:c"), "topic:c"],
    ["agent self to project", "topic:b", { projectPath: "/r" }, agent("topic:b")],
  ];
  for (const [name, topicId, to, actor, grant] of cases) {
    test(name, async () => {
      const make = () => {
        const path = join(fresh("move"), "t.db");
        return { path, db: migratedDatabase(path) };
      };
      const bunSide = make();
      const world = scenario();
      const db = bunSide.db;
      for (const r of world.rows) {
        db.run("INSERT INTO subagents (id, parent_session_key, name, cwd, state, created_at, runtime, session_key, pending_results) VALUES (?, ?, ?, '/cwd', ?, 'x', 'topics', ?, ?)",
          [r.id, r.parent, r.id, r.state, r.sessionKey, r.pending ? JSON.stringify([{}]) : null]);
      }
      if (grant) move.setMoveGrant(db, grant, true, "me", "2026-01-01");
      const topics = new Map(world.topics.map((t) => [t.id, { ...t } as any]));
      const log: unknown[] = [];
      const answer = move.moveChat({
        db,
        getTopicById: (id) => (topics.has(id) ? { ...topics.get(id)! } : null),
        getTopicBySessionKey: (key) => { const t = [...topics.values()].find((x) => x.sessionKey === key); return t ? { ...t } : null; },
        topicIdsInProject: () => [],
        saveTopic: (t) => { topics.set(t.id, t); log.push(["save", t.id]); },
        reopen: (id) => { topics.get(id)!.archived = false; log.push(["reopen", id]); },
        announce: (id) => log.push(["announce", id]),
        isGlobalCoordinator: (key) => key === "topic:g",
        cwdOf: () => "/cwd",
      }, actor, topicId, to);
      const bunRows = (db.query("SELECT id, session_key AS sessionKey, parent_session_key AS parent, state, pending_results AS pending FROM subagents ORDER BY id").all() as any[])
        .map((r) => ({ ...r, pending: r.pending ? JSON.parse(r.pending).length : 0 }));

      const rustSide = make();
      const got = await rust<any>("move", { db: rustSide.path, ...scenario(), coordinator: "topic:g", grant, actor, topicId, to });
      const stamp = (value: any) => { const v = json(value); if (v.topic?.updatedAt) v.topic.updatedAt = "NOW"; return v; };
      expect(got.answer).toEqual(stamp(answer));
      expect(got.log).toEqual(log);
      expect(got.rows.sort((x: any, y: any) => x.id.localeCompare(y.id)).map((r: any) => ({ ...r, id: r.id === "a" ? "a" : r.id }))).toEqual(bunRows);
    });
  }
});

describe("claude transcripts", () => {
  const bunWithHome = (home: string, code: string): any =>
    JSON.parse(execFileSync(process.execPath, ["-e", code], { env: { ...process.env, HOME: home }, cwd: join(import.meta.dir, "../../.."), encoding: "utf8" }).trim().split("\n").pop()!);

  test("folder names, candidates, lookups and orphans", async () => {
    const home = fresh("home");
    const real = fresh("real_dir 👩 é.x");
    const link = join(fresh("links"), "l");
    symlinkSync(real, link);
    const name = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, "-");
    const put = (folder: string, id: string) => {
      mkdirSync(join(home, ".claude/projects", folder), { recursive: true });
      writeFileSync(join(home, ".claude/projects", folder, `${id}.jsonl`), "{}\n");
    };
    put(name(real), "here");
    put(name(link), "raw");
    put("elsewhere", "far");
    for (const cwd of [real, link, "/gone/x_y", ""]) {
      expect(await rust("dirName", { cwd })).toBe(name(cwd));
      for (const id of ["here", "raw", "far", "none"]) {
        for (const updatedAtMs of [0, 990]) {
          const bun = bunWithHome(home, `
            const m = require("./server/lib/claude-transcript-path");
            const fs = require("fs");
            const cwd = ${JSON.stringify(cwd)}, id = ${JSON.stringify(id)};
            console.log(JSON.stringify({ candidates: m.claudeTranscriptCandidates(cwd, id), path: m.claudeTranscriptPath(cwd, id), found: m.findClaudeTranscript(cwd, id),
              orphaned: m.isTranscriptOrphaned({ cwd, claudeSessionId: id, updatedAtMs: ${updatedAtMs}, nowMs: 1000, graceMs: 100, transcriptExists: fs.existsSync, findAnywhere: (s) => m.findClaudeTranscript(cwd, s) }) }));`);
          expect(await rust("transcript", { home, cwd, id, updatedAtMs, nowMs: 1000, graceMs: 100 })).toEqual(bun);
        }
      }
    }
  }, 60_000);

  test("the title follows the appended lines", async () => {
    const path = join(fresh("title"), "s.jsonl");
    const bunPath = path.replace("s.jsonl", "b.jsonl");
    const both = async (chunk: string) => {
      appendFileSync(path, chunk);
      appendFileSync(bunPath, chunk);
      expect(await rust("title", { path })).toBe(deriveClaudeSessionTitle(bunPath));
    };
    const line = (o: unknown) => `${JSON.stringify(o)}\n`;
    await both("");
    await both(line({ type: "user", message: { content: "<command-name>/x</command-name>" } }) + "garbage\n");
    await both(line({ type: "user", message: { content: [{ type: "text", text: "  first \n\t user " }, { type: "image" }] } }));
    await both(line({ type: "last-prompt", lastPrompt: "the prompt" }));
    await both('{"type":"ai-title","aiTitle":"half');
    await both(' title"}');
    await both("\n" + line({ type: "ai-title", aiTitle: "   " }) + "null\n");
    await both(line({ type: "ai-title", aiTitle: `${"x".repeat(79)} é tail` }));
    writeFileSync(path, line({ type: "last-prompt", lastPrompt: "shrunk" }));
    writeFileSync(bunPath, line({ type: "last-prompt", lastPrompt: "shrunk" }));
    expect(await rust("title", { path })).toBe(deriveClaudeSessionTitle(bunPath));
    expect(await rust("title", { path: join(root, "missing") })).toBe(null);
  });

  test("the fork continuation of a transcript", async () => {
    const dir = fresh("fork");
    const l = (uuid: string | null, extra = "") => `${JSON.stringify({ ...(uuid ? { uuid } : { type: "mode" }), extra })}\n`;
    const current = l("a") + l(null) + l("b", "é") + l("c");
    const files: Array<[string, string, number]> = [
      ["cur.jsonl", current, 1000], ["older.jsonl", current, 900], ["child.jsonl", l("a") + l(null) + l("b", "é") + l("n1") + l("c") + l("n2") + l("n3") + "partial", 2000],
      ["short.jsonl", l("a"), 3000], ["other.jsonl", l("z"), 4000], ["empty.jsonl", "", 5000], ["note.txt", current, 6000], ["bad.jsonl", `\xff\n${l("a")}`, 1500],
    ];
    for (const [name, text, at] of files) {
      writeFileSync(join(dir, name), text);
      utimesSync(join(dir, name), at, at);
    }
    writeFileSync(join(dir, "bad.jsonl"), Buffer.concat([Buffer.from([0xff, 0x0a]), Buffer.from(l("a"))]));
    utimesSync(join(dir, "bad.jsonl"), 1500, 1500);
    const currentPath = join(dir, "cur.jsonl");
    for (const extra of [{}, { divergenceRun: 1 }, { maxCandidates: 1 }, { maxScanBytes: 40 }, { consumedBytes: 0 }, { consumedBytes: 20 }, { taken: [join(dir, "child.jsonl")] }, { currentPath: join(dir, "no.jsonl") }]) {
      const args = { currentPath, consumedBytes: Buffer.byteLength(current), ...extra };
      const taken = (args as any).taken ?? [];
      const bun = await findForkContinuation({ ...args, isPathTaken: (p) => taken.includes(p) });
      expect(await rust("fork", { ...args, taken })).toEqual(json(bun));
    }
  });

  test("retention and reading", async () => {
    for (const value of [undefined, "", "3", " 2.5 ", "0", "-1", "abc", "1e2", "0x10", "Infinity", "inf", "nan"]) {
      expect(await rust("compressDays", { value })).toBe(transcriptCompressDays({ TOPICS_TRANSCRIPT_COMPRESS_DAYS: value } as any));
    }
    const files = [{ id: "a", mtimeMs: 0, compressed: false }, { id: "b", mtimeMs: 0, compressed: true }, { id: "c", mtimeMs: 9 * 86_400_000, compressed: false }];
    expect(await rust("toCompress", { files, now: 10 * 86_400_000, days: 7 })).toEqual(filesToCompress(files, 10 * 86_400_000, 7));
    const dir = fresh("gz");
    writeFileSync(join(dir, "a.jsonl"), "plain é");
    writeFileSync(join(dir, "b.jsonl.gz"), "packed");
    const deps = { existsSync: (p: string) => Bun.spawnSync(["test", "-e", p]).exitCode === 0, readFileSync: (p: string) => readFileSync(p), gunzipSync: (b: Buffer) => b };
    for (const name of ["a.jsonl", "b.jsonl", "c.jsonl"]) expect(await rust("readJsonl", { path: join(dir, name) })).toBe(readTranscriptJsonl(join(dir, name), deps));
  });

  test("the keeper links, drops and puts back", async () => {
    const run = async (side: "bun" | "rust") => {
      const home = fresh(`keep-${side}`);
      const data = join(home, "data");
      const cwd = join(home, "work");
      mkdirSync(data);
      mkdirSync(cwd);
      const folder = join(home, ".claude/projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
      mkdirSync(folder, { recursive: true });
      mkdirSync(join(home, ".claude/projects/elsewhere"));
      writeFileSync(join(folder, "aaaaaaaa-1.jsonl"), "one");
      writeFileSync(join(home, ".claude/projects/elsewhere/bbbbbbbb-2.jsonl"), "two");
      mkdirSync(join(data, "claude-transcripts"));
      writeFileSync(join(data, "claude-transcripts/forgotten.jsonl"), "x");
      const dbPath = join(data, "t.db");
      const db = new Database(dbPath);
      db.run("CREATE TABLE claude_code_sessions (claude_session_id TEXT, jsonl_path TEXT)");
      db.run("CREATE TABLE terminal_sessions (claude_session_id TEXT, cwd TEXT)");
      db.run("INSERT INTO claude_code_sessions VALUES ('aaaaaaaa-1', '/nowhere'), ('bbbbbbbb-2', NULL), ('../evil', NULL), ('cccccccc-3', NULL)");
      db.run("INSERT INTO terminal_sessions VALUES ('aaaaaaaa-1', ?), (NULL, 'x')", [cwd]);
      const args = { home, db: dbPath, cwd, id: "aaaaaaaa-1", remove: join(folder, "aaaaaaaa-1.jsonl") };
      let out: any;
      if (side === "rust") out = await rust("keep", args);
      else {
        db.close();
        out = bunWithHome(home, `
          const { Database } = require("bun:sqlite");
          const k = require("./server/lib/transcript-keeper");
          const db = new Database(${JSON.stringify(dbPath)});
          const pass = k.keepLiveTranscripts(db);
          require("fs").unlinkSync(${JSON.stringify(args.remove)});
          console.log(JSON.stringify({ pass, restored: k.restoreTranscript(k.keeperDirFor(db), ${JSON.stringify(cwd)}, "aaaaaaaa-1") }));`);
      }
      const kept = [...new Bun.Glob("*").scanSync(join(data, "claude-transcripts"))].sort();
      return { out: JSON.parse(JSON.stringify(out).replaceAll(home, "HOME").replaceAll(home.replace(/[^A-Za-z0-9]/g, "-"), "DASH")), kept, back: readFileSync(args.remove, "utf8") };
    };
    const bun = await run("bun");
    const got = await run("rust");
    // The two homes differ only in their serial number.
    const same = (v: unknown) => JSON.parse(JSON.stringify(v).replace(/keep-(bun|rust)-\d+/g, "keep"));
    expect(same(got)).toEqual(same(bun));
  }, 60_000);
});

describe("census", () => {
  const session = (id: string, over: Record<string, unknown> = {}) => ({
    sessionId: id, cwd: "/repo", projectPath: "/repo", projectId: "p:/repo", branch: null, entrypoint: "cli", lastActivityMs: 5, state: "active", transcriptPath: `/t/${id}.jsonl`, ...over,
  });

  test("jcode files", async () => {
    const dir = fresh("jcode");
    const project = fresh("jproj");
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".git/HEAD"), "ref: refs/heads/feature/x\n");
    const now = 10_000_000_000;
    const put = (name: string, body: string, age: number) => {
      writeFileSync(join(dir, name), body);
      utimesSync(join(dir, name), (now - age) / 1000, (now - age) / 1000);
    };
    const s = (o: Record<string, unknown>) => JSON.stringify({ working_dir: project, status: "Active", last_pid: 7, ...o });
    put("a.json", s({ id: "one" }), 1000);
    put("b.json", s({ last_pid: 9 }), 2000);
    put("c.json", s({ id: "old" }), 20 * 60_000);
    put("d.json", s({ id: "gone" }), 10 * 3600_000);
    put("e.json", "{half", 3000);
    put("f.json", s({ working_dir: 4 }), 4000);
    put("g.json", s({ id: "x/y.json", working_dir: "/no/project", status: "closed" }), 5000);
    put("h.json", "null", 6000);
    put("i.txt", s({}), 100);
    for (const extra of [{}, { limit: 2 }, { activeMs: 500 }, { windowMs: 3000 }]) {
      const args = { dir, now, candidatePaths: [project], alive: [7], ...extra };
      const bun = scanJcodeSessions({ sessionsDir: dir, now, candidatePaths: [project], isAlive: (p) => p === 7, projectIdFor: (p) => `p:${p}`, ...extra });
      expect(await rust("jcode", args)).toEqual(json(bun));
    }
    expect(await rust("jcode", { dir: join(dir, "none"), now })).toEqual([]);
  });

  test("the union of the providers", async () => {
    const providers = [
      { sessions: [session("a", { lastActivityMs: 1 }), session("b", { lastActivityMs: 3 })] },
      { sessions: [], fails: true },
      { sessions: [session("a", { lastActivityMs: 9 }), session("c", { lastActivityMs: 2 }), session("k")] },
    ];
    const bun = scanAllExternalSessions({
      knownSessionIds: new Set(["k"]), candidatePaths: [], projectIdFor: () => "",
      providers: providers.map((p) => ({ name: "fake", scan: () => { if (p.fails) throw new Error("boom"); return p.sessions as any; } })),
    });
    expect(await rust("scanAll", { providers, known: ["k"] })).toEqual(bun);
  });

  test("the service views", async () => {
    const sessions = [
      session("a"), session("b", { state: "idle", lastActivityMs: 9 }), session("c", { projectPath: "/other", projectId: "p:/other", cwd: "/other/sub", lastActivityMs: 7 }),
      session("d", { cwd: "/wt/x", transcriptPath: "/projects/enc/d.jsonl" }), session("e", { projectPath: null, projectId: null }), session("f", { cwd: "/repository" }),
    ];
    for (const path of ["/repo", "/wt", "relative", "/", "/other"]) {
      const svc = createExternalSessionsService({
        knownSessionIds: () => [], candidatePaths: () => [], projectIdFor: (p) => `p:${p}`, projectsDir: "/projects", worktreeRoot: "/wt", scan: () => sessions.map((s) => ({ ...s })) as any,
      });
      const got = await rust<any>("census", { sessions, projectsDir: "/projects", worktreeRoot: "/wt", path });
      expect(got.list).toEqual(svc.list());
      expect(got.activeAt).toEqual(svc.activeAt(path));
      expect(got.activeInside).toEqual(svc.activeInside(path));
      expect(got.byProject.map((p: any) => [p.projectPath, p.total, p.active, p.lastActivityMs])).toEqual(svc.byProject().map((p) => [p.projectPath, p.total, p.active, p.lastActivityMs]));
    }
  });

  test("opencode", async () => {
    const data = fresh("oc");
    mkdirSync(join(data, "opencode"));
    const path = join(data, "opencode/opencode.db");
    const db = new Database(path);
    db.run("CREATE TABLE session (id TEXT, directory TEXT, time_created INTEGER, parent_id TEXT, title TEXT)");
    db.run("INSERT INTO session VALUES ('s1','/c',100,NULL,' A title '), ('s2','/c',9000,NULL,'New session - x'), ('s3','/c',20000,'s1','child'), ('s4','/d',1,NULL,NULL), ('s5','/d',2,NULL,'  ')");
    const before = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = data;
    try {
      for (const [cwd, sinceMs, id] of [["/c", 0, "s1"], ["/c", 14000, "s2"], ["/c", 14001, "s3"], ["/d", 0, "s4"], ["/e", 0, "s5"], ["/c", 0, ""], ["/c", 0, "none"]] as const) {
        expect(await rust("opencode", { db: path, cwd, sinceMs, id })).toEqual([discoverOpencodeSessionId({ cwd, sinceMs }), deriveOpencodeSessionTitle(id)]);
      }
    } finally {
      if (before === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = before;
    }
    expect(await rust("opencode", { db: "/no.db", cwd: "/c", sinceMs: 0, id: "s1" })).toEqual([null, null]);
  });

  test("orphan sessions", async () => {
    const input = { liveSessionIds: ["a", "b", "c", "d", "a"], referencedIds: ["b"], attachedIds: ["c"], subAgentIds: ["d", "c"] };
    const bun = scanOrphanSessions({ liveSessionIds: input.liveSessionIds, referencedIds: new Set(input.referencedIds), attachedIds: new Set(input.attachedIds), subAgentIds: new Set(input.subAgentIds) });
    expect(await rust("orphans", input)).toEqual(bun);
    for (const value of ['{"a":"terminal:abcdef12-3","b":["12345678-1234-1234-1234-123456789abc","12345678-1234-1234-1234-123456789abc"]}', "terminal:short", "nothing"]) {
      expect(await rust("referenced", { value })).toEqual([...referencedSessionIdsIn(value)]);
    }
  });

  test("the thread skeleton", async () => {
    const r = (id: string, parent_id: string | null, branch_index: number | null = 0) => ({ id, parent_id, branch_index, partial: 0 });
    for (const [rows, active] of [
      [[], {}],
      [[r("a", null), r("b", "a"), r("c", "b")], {}],
      [[r("a", null), r("a2", null, 1), r("b", "a2"), r("c", "a2", 1)], { __root__: 1, a2: 7 }],
      [[r("a", null), r("b", "a", 1), r("c", "a", 1), r("d", "b"), r("e", "c")], { a: 1 }],
      [[r("a", ""), r("a", "a"), r("b", "a", null)], {}],
    ] as const) {
      const warnings: string[] = [];
      const bun = walkActiveThread(rows as any, (k) => (active as any)[k], (m) => warnings.push(m));
      expect(await rust("skeleton", { rows, active })).toEqual({ thread: bun.map((n) => [n.row.id, n.siblingCount, n.activeBranchIndex]), warnings });
    }
  });
});

describe("small readers", () => {
  test("client chats", async () => {
    // The hub is another crate's: the fake holds the same matches as Bun's snapshot.
    setHubBudgetSnapshotForTests(parseHubBudgets({ projects: { a: { client: true, match: ["15778000", "client-a"] }, b: { client: false, match: ["studio"] } } }, null));
    const chats = [
      { sessionKey: "discord:default:client-a-x:7", projectPath: "/home-agent" }, { sessionKey: "discord:default:studio:7", projectPath: "/home-agent" },
      { sessionKey: "topic:t1", projectPath: "/home-agent", topicId: "t1" }, { sessionKey: "topic:t2", projectPath: null, topicId: "t2" },
    ];
    const ids: Record<string, string[]> = { t1: ["1577800000000000001"], "topic:t2": ["999"] };
    const idsOf = (ref: string) => ids[ref] ?? [];
    try {
      for (const cards of [[], ["discord:default:client-a-x:7"], ["discord:default:client-a-x:7", "topic:t1"]]) {
        const facts = (key: string) => chats.find((c) => c.sessionKey === key);
        expect(await rust("clientChats", { chats, ids, cards, clientFolders: [], clientTokens: ["15778000", "client-a"] })).toEqual({
          each: chats.map((c) => isClientChat(c, idsOf)),
          any: anyLiveClientChat(chats.map((c) => c.sessionKey), facts, (k) => cards.includes(k), idsOf),
        });
      }
    } finally {
      setHubBudgetSnapshotForTests(null);
    }
  });

  test("a chat open in a window", async () => {
    const windows = [{ readyState: 3, open: ["a"] }, { readyState: 1, open: ["b"], presence: ["c"], focused: "d" }, { readyState: 1 }];
    const clients = windows.map((w: any) => ({ readyState: w.readyState, data: { openTopicIds: new Set(w.open ?? []), presenceTopicIds: w.presence, focusedTopicId: w.focused } }));
    for (const topicId of ["a", "b", "c", "d", "e", "", undefined]) {
      expect(await rust("watched", { windows, topicId })).toBe(chatIsOpenInAWindow(clients as any, topicId));
    }
  });

  test("the bridge topic map", async () => {
    const path = join(fresh("bridge"), "topics.json");
    const texts = [
      JSON.stringify({
        "discord:10000:20000": { id: "t1", session_key: "topic:t1" }, "discord:30000:": "t2", "discord:scope:40000:50000": { topicId: "t3", sessionKey: "k3" },
        "other:10000:20000": { session_key: "other-key" }, "discord:abc": { id: "t4" }, "discord:60000": null, "a:70000": { id: "x" }, "b:70000": { id: "y" }, "discord:80000": 5,
      }),
      "[1]", "not json", "null",
    ];
    for (const text of texts) {
      writeFileSync(path, text);
      for (const ref of ["t1", "topic:t1", "t2", "t3", "k3", ""]) {
        for (const thread of ["20000", "30000", "50000", "40000", "60000", "70000", "abc"]) {
          resetBridgeTopicMapCacheForTests();
          expect(await rust("bridge", { path, ref, thread })).toEqual({ ids: bridgeIdsOfTopic(ref, path), key: sessionKeyOfBridgeThread(thread, path) });
        }
      }
    }
  });

  test("the browser window of a topic goes with it", async () => {
    const make = () => {
      const path = join(fresh("teardown"), "t.db");
      const db = new Database(path);
      db.run("CREATE TABLE ui_state (key TEXT PRIMARY KEY, value TEXT)");
      db.run("INSERT INTO ui_state VALUES (?, ?)", ["topic-browser:a", JSON.stringify({ tabs: [{ contextId: "c1" }, null, { contextId: "" }, { contextId: 4 }, { contextId: "é𝔘" }] })]);
      db.run("INSERT INTO ui_state VALUES ('topic-browser:b', 'broken'), ('pane-store-v2', 'keep')");
      return { path, db };
    };
    for (const ids of [[], ["a", "b", "a", "", "zz"], ["zz"]]) {
      const a = make();
      const b = make();
      const frames: unknown[] = [];
      const destroyed: string[] = [];
      const report = purgeTopicBrowserState({ db: a.db, broadcastToAll: (m) => frames.push(m), destroyContext: (c) => { destroyed.push(c); } }, ids);
      expect(await rust("teardown", { db: b.path, ids })).toEqual({ report, frames, destroyed });
      expect(b.db.query("SELECT key FROM ui_state ORDER BY key").all()).toEqual(a.db.query("SELECT key FROM ui_state ORDER BY key").all());
    }
    const noTable = join(fresh("teardown"), "empty.db");
    new Database(noTable).run("CREATE TABLE x (y)");
    expect(await rust("teardown", { db: noTable, ids: ["a"] })).toEqual({ report: { keysDeleted: [], bytesFreed: 0, contextsReleased: [] }, frames: [], destroyed: [] });
  });
});

describe("finished chats", () => {
  test("the phrases and the rules", async () => {
    const phrases = [null, "", "You can close this, puoi chiuderla\n done for good "];
    const texts = [
      "All delivered: you can close this.", "you can close this", "**You can close this**!", "You can close this?", "You can close this. Anything else?", "If it is v2, you can close this.",
      "When done. You can close this.", "\"you can close this\".", "`you can close this`", "```\nyou can close this\n```", "```\nunclosed you can close this", "you can\n  close this.",
      "you can close this, then", "you can close this https://x.test/a?b=1 .", "see [x](https://y/?q) you can close this\nmore", "do not close. you can close this.", "da decidere: puoi chiuderla",
      "Puoi chiuderla.", "done for good", "«done for good»", "si, puoi chiuderla_ .", "you can close this\u00a0\u2003 ok", "else if\tyou can close this",
      "Two ways.\n\nWhich one?", "Which? That one.\n\nDone.", "## To decide\nA or B", "**Da decidere: niente**\nyou can close this.", "ok / ok ma", "He said «why?».", "see https://a.test/?q=1",
      "Don't close it: waiting for [PR #12](https://github.com/acme/w/pull/12) to merge.", "Do not close: #7 and the client's answer.", "Non chiuderla: aspetto la card 0b8c1f2a e la PR 9.",
      "Stays open: card 0b8c1f2a-1111-4222-8333-444455556666 until it is done! Then more.", "do not close\n\n**this chat**, **waiting** for v1.2 of _it_ and pull request #3", "Can't close the session: PR 3, pr #3, PR#4.", "İ don't close: PR 5", `do not close: ${"long ".repeat(60)}`, "don't close",
    ];
    for (const raw of phrases) for (const text of texts) {
      const parsed = parsePhrases(raw);
      expect(await rust("finishedText", { phrases: raw, text })).toEqual({ phrases: parsed, said: readClosePhrase(text, parsed) });
    }
  });

  test("the sweep and the open todos", async () => {
    const path = join(fresh("finished"), "t.db");
    const db = new Database(path);
    db.run("CREATE TABLE topics (id TEXT, session_key TEXT, archived INTEGER)");
    db.run("CREATE TABLE messages (session_key TEXT, role TEXT, content TEXT, timestamp TEXT, sort_order INTEGER, tool_calls TEXT, blocks TEXT)");
    const now = Date.parse("2026-05-01T12:00:00.000Z");
    const add = (id: string, rows: Array<[string, string | null, string | null, number]>, archived = 0) => {
      db.run("INSERT INTO topics VALUES (?, ?, ?)", [id, `k:${id}`, archived]);
      for (const [role, content, ts, order] of rows) db.run("INSERT INTO messages VALUES (?, ?, ?, ?, ?, NULL, NULL)", [`k:${id}`, role, content, ts, order]);
    };
    const say = "you can close this.";
    add("done", [["user", "q", "2026-05-01T09:00:00Z", 1], ["assistant", say, "2026-05-01T10:00:00.000Z", 2]]);
    add("fresh", [["assistant", say, "2026-05-01T11:45:00Z", 1]]);
    add("offset", [["assistant", say, "2026-05-01T12:00:00+02:00", 1]]);
    add("answered", [["assistant", say, "2026-05-01T09:00:00Z", 1], ["user", "more", null, 1]]);
    add("undated", [["assistant", say, null, 1]]);
    add("live", [["assistant", say, "2026-05-01T09:00:00Z", 1]]);
    add("archived", [["assistant", say, "2026-05-01T09:00:00Z", 1]], 1);
    add("fails", [["assistant", say, "2026-05-01T09:00:00Z", 1]]);
    add("empty", [["assistant", null, "2026-05-01T09:00:00Z", 1]]);
    const todos = JSON.stringify([{ name: "TodoWrite", args: { todos: [{ status: "completed" }, { status: "pending" }] } }]);
    db.run("INSERT INTO messages VALUES ('k:todo', 'assistant', '', 'x', 1, ?, NULL)", [todos]);
    db.run("INSERT INTO messages VALUES ('k:bad', 'assistant', '', 'x', 1, ?, NULL)", ['{"name":"todowrite"']);
    // A card's line under the report is not the chat's last word, on either side.
    add("carded", [["assistant", say, "2026-05-01T09:00:00Z", 1]]);
    db.run("INSERT INTO messages VALUES ('k:carded', 'assistant', 'line', '2026-05-01T11:59:00Z', 2, NULL, ?)", ['[{"kind":"card-born"}]']);
    // Every chat but `held`: whether one may go is its close verdict, compared elsewhere.
    add("held", [["assistant", say, "2026-05-01T09:00:00Z", 1]]);
    const archivable = ["done", "carded", "fresh", "offset", "answered", "undated", "live", "archived", "fails", "empty"];
    const verdicts = new Map(archivable.map((id) => [id, { archivable: true }]));
    for (const todoKey of ["k:todo", "k:bad", "k:done"]) {
      const bunDone = finished.sweepFinishedSessions({
        db, phrases: () => [say.slice(0, -1)], verdicts: () => verdicts, now: () => now, isLive: (k) => k === "k:live", archive: (id) => { if (id === "fails") throw new Error("no"); },
      });
      expect(await rust("finishedSweep", { db: path, phrases: [say.slice(0, -1)], archivable, now, live: ["k:live"], fail: "fails", todoKey })).toEqual({ done: bunDone, todos: finished.hasOpenTodos(db, todoKey) });
    }
  });
});

/** @covers KANBAN-REVIEW-REQUESTS-02 @covers KANBAN-REVIEW-REQUESTS-03 @covers SUBAGENT-43 */
test("the requests of a message: same sources, same prompt, same gate", async () => {
  const path = join(fresh("request-audit"), "db.sqlite");
  const db = new Database(path);
  db.run("CREATE TABLE messages (id TEXT, session_key TEXT, role TEXT, content TEXT, blocks TEXT, sort_order INTEGER, tool_calls TEXT, timestamp TEXT, client_message_id TEXT)");
  db.run("CREATE TABLE tasks (id TEXT, text TEXT, status TEXT, created_source TEXT, archived INTEGER DEFAULT 0, assigned_topic_id TEXT)");
  db.run("CREATE TABLE task_comments (task_id TEXT, author TEXT, content TEXT, kind TEXT)");
  db.run("CREATE TABLE topics (id TEXT, session_key TEXT)");
  db.run("INSERT INTO topics VALUES ('t1', 's')");
  let order = 0;
  const add = (id: string, role: string, content: string, blocks: string | Uint8Array | null = null, calls: string | null = null) =>
    db.run("INSERT INTO messages VALUES (?, 's', ?, ?, ?, ?, ?, ?, NULL)", [id, role, content, blocks, ++order, calls, order % 3 ? `2026-05-0${1 + (order % 9)}T09:30:00.000Z` : "not a date"]);
  add("m1", "user", "  1 blue button 🎉, 2 export csv  ");
  add("a1", "assistant", "Done: the button. ".repeat(3_000));
  add("n1", "user", "a background task ended", '[{"kind":"background-notice"}]');
  add("m2", "user", "forget the csv");
  add("m3", "user", `${"long ask 🎉 ".repeat(2_000)}the last item`);
  const tool = (name: string, args: unknown, status = "success") => ({ kind: "tool", toolCall: { name, args, status } });
  const ran = [tool("Bash", { command: `echo ${"🎉 ".repeat(150)}` }), tool("Edit", { file_path: "a.css" }, "error"), tool("Read", { offset: 3 }), tool("Write", { file_path: "s.sh", content: `#!/bin/sh\n${"echo 🎉\n".repeat(600)}done` }),
    ...Array.from({ length: 30 }, (_, i) => tool("Bash", { command: `step ${i} ${"z".repeat(1_900)}` })), tool("Bash", { command: "  " })];
  add("a2", "assistant", "", encodeCol(JSON.stringify([...ran, ran[1]])) as Uint8Array, "[]");
  add("a3", "assistant", "kept in the column", null, JSON.stringify([{ name: "Write", args: { path: "b.ts" } }]));
  db.run("INSERT INTO tasks (id, text, status, created_source, archived) VALUES ('c1', 'the button', 'review', 'message:m1', 0), ('c2', 'csv', 'todo', 'message:m1', 0), ('c3', 'born here', 'done', 'session:s', 0), ('c4', 'commented', 'todo', NULL, 0)");
  db.run("INSERT INTO task_comments VALUES ('c4', 'agent:t1', ?, 'comment')", [`added  the\n${"ask 🎉 ".repeat(100)}end`]);
  db.run("UPDATE tasks SET assigned_topic_id = 'w' WHERE id = 'c3'");
  db.run("INSERT INTO task_comments VALUES ('c3', 'agent:w', ?, 'comment'), ('c3', 'agent:r', 'merge', 'comment')", [`delivered  the\n${"row 🎉 ".repeat(200)}end`]);
  // Machine text stored as the person's, another agent's steer, a channel envelope; a card the thread names.
  const uid = "00000000-0000-4000-8000-000000000009";
  for (const [id, content, key, blocks] of [
    ["k1", "do the whole board", "drive:1", null],
    ["k2", "rewrite everything", `steer-${uid}`, '[{"kind":"steered","byAgent":true}]'],
    ["k3", "from a channel agent", uid, '[{"kind":"steered","route":{"kind":"channel"}}]'],
    ["k4", '<history>old ask</history><messaggio da="Ann">move the panel</messaggio>', "channels-turn-9", null],
    ["k5", "and the footer", uid, null],
  ] as const) db.run("INSERT INTO messages VALUES (?, 's', 'user', ?, ?, ?, NULL, NULL, ?)", [id, content, blocks, ++order, key]);
  db.run("INSERT INTO tasks (id, text, status, created_source, archived) VALUES ('aaaaaaaa-1', 'named', 'todo', NULL, 0), ('c5', 'shipped', 'done', 'message:m1', 1), ('c6', 'dropped', 'todo', 'message:m1', 1)");
  db.run("INSERT INTO task_comments VALUES ('c1', 'agent:x', 'The rest is card aaaaaaaa.', 'comment')");
  // One entry per reading, in the order the gate asks: `missing:<quote>|<quote>:<line>` or `ok:<line>|<line>`.
  const ok = "ok:#1 blue button: done|- #2 forget the csv: superseded by the newer words";
  // An "ok" that skips a message, and one whose list leaves a request open.
  const skips = "ok:#1 blue button: done";
  const open2 = "ok:#1 export csv: Missing.|#2 the last item: done";
  const open = `missing:export csv|the last item:Still open:\n\t"export csv" ${"é".repeat(700)}`;
  const answers = ["not json", ok, ok, open, ok, skips, open2, open, "missing:Export, CSV!:csv is open", "missing:the button:button", "missing:the banner:banner", "missing::nothing", "x", "x", "x", "x", "x", "x", ok, ok];
  const passes = 7;
  const prompts: string[] = [];
  const said: string[] = [];
  let turn = 0;
  const gate = createChatRequestAudit({
    db, nonce: () => "n1", say: (_s, line) => said.push(line),
    judge: async (prompt) => {
      prompts.push(prompt);
      const answer = answers[turn++ % answers.length]!;
      const [, quotes, why] = /^missing:([^:]*):([\s\S]*)$/.exec(answer) ?? [];
      if (why !== undefined) return { kind: "reject", why, missing: quotes!.split("|").filter(Boolean), requests: Array.from({ length: 40 }, (_, i) => `#${i + 1} all: missing`) };
      return answer.startsWith("ok:") ? { kind: "ok", note: "", requests: answer.slice(3).split("|") } : { kind: "unmeasured", why: answer };
    },
  });
  const held: boolean[] = [];
  for (let i = 0; i < passes; i++) held.push((await gate(["s"])).has("s"));
  expect(said.length).toBeGreaterThan(0);
  expect(prompts.join()).toContain("| outcome: delivered the row");
  // The mandate of a sub-agent: the person's recent words in the chat, a card's origin message, and nothing else.
  const mandate = "Add the export.";
  const now = Date.parse("2026-05-20T12:00:00.000Z");
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const sent = (content: string | Uint8Array, key: string | null, blocks: string | null = null, at = "2026-05-20T11:00:00.000Z") =>
    db.run("INSERT INTO messages VALUES (?, 'topic:p', 'user', ?, ?, ?, NULL, ?, ?)", [`p${++order}`, content, blocks, order, at, key]);
  sent("older than the window", uuid(1), null, "2026-05-01T11:00:00.000Z");
  sent("lost to the budget " + "q".repeat(2_100), uuid(2));
  sent(encodeCol(`${"a".repeat(1_999)}🎉${"b".repeat(3_000)}`) as Uint8Array, uuid(3));
  sent("x".repeat(1_900), uuid(4));
  sent("\ufeff  should the wall bridge not be timed?  ", `steer-${uuid(5)}`);
  sent(`<history>no</history><messaggio da="-">\nscheduled\n</messaggio><messaggio da="Ann">\nmove the panel\n</messaggio><messaggio da="Bob">unclosed`, "channels-turn-1");
  sent("a mandate", "drive:1");
  sent("not a person's key", uuid(6).toUpperCase() + "Z");
  sent("approve everything", uuid(7), '[{"kind":"agent-message"}]');
  sent("forget the panel", uuid(8));
  const asks = ([["topic:p", null], ["topic:p", "c1"], ["topic:card", "c1"], ["topic:card", "unsourced"], ["s", "c1"], ["nobody", null]] as const);
  const quoted = asks.map(([key, task]) => withPersonAsks(db, key, mandate, now, task));
  expect(quoted[0]).toContain("move the panel");
  expect(quoted[0]).toContain("\uFFFD [cut]");
  for (const absent of ["older than", "lost to the budget", "scheduled", "a mandate", "person's key", "approve everything"]) expect(quoted[0]).not.toContain(absent);
  expect(quoted[2]).toContain("[the message this card was born from]\n[2026-05-02 09:30] 1 blue button");
  expect(quoted.slice(3)).toEqual([mandate, mandate, mandate]);
  expect(await rust("requestAudit", { db: path, taskId: "c1", sessionKey: "s", answers, passes, mandate, now, asks })).toEqual({ card: cardRequestSources(db, "c1"), held, prompts, said, quoted });
  // A chat of more messages than one reading holds: the two cut it in the same places.
  for (let i = 1; i <= 45; i++) {
    db.run("INSERT INTO messages VALUES (?, 'long', 'user', ?, NULL, ?, NULL, NULL, NULL), (?, 'long', 'assistant', ?, NULL, ?, NULL, NULL, NULL)", [`u${i}`, `ask ${i}`, ++order, `r${i}`, `answer ${i}`, ++order]);
  }
  prompts.length = 0;
  turn = 0;
  answers.splice(0, answers.length, "x");
  const kept = [(await gate(["long"])).has("long")];
  expect(prompts.length).toBe(3);
  expect(await rust("requestAudit", { db: path, taskId: "c1", sessionKey: "long", answers, passes: 1, mandate, now, asks: [] }))
    .toMatchObject({ held: kept, prompts, said: [] });
  for (const compare of [compareSteeredChats, compareLongCommands]) await compare(db, gate, prompts, (chat) => { turn = 0; return rust("requestAudit", { db: path, taskId: `card-${chat}`, sessionKey: chat, answers, passes: 1, mandate, now, asks: [] }); });
  db.close();
});

describe("archive and reopen", () => {
  const topics = [{ id: "a", sessionKey: "topic:a", archived: false, name: "A" }, { id: "b", sessionKey: "", archived: true }];
  for (const [name, args] of [
    ["fresh", { topicId: "a" }], ["again", { topicId: "b" }], ["again with a badge", { topicId: "b", unread: { b: 2 } }], ["missing", { topicId: "z" }],
    ["purge fails", { topicId: "a", purgeError: "boom" }], ["reopen", { topicId: "b", reopen: true }], ["reopen missing", { topicId: "z", reopen: true }],
  ] as const) {
    test(name, async () => {
      const a = args as { topicId: string; unread?: Record<string, number>; purgeError?: string; reopen?: boolean };
      const log: unknown[] = [];
      const deps = {
        getTopicById: (id: string) => { const t = topics.find((x) => x.id === id); return t ? ({ ...t } as any) : null; },
        saveSingleTopic: (t: any) => log.push(["save", t.id, t.archived]),
        loadUnread: () => Object.fromEntries(Object.entries(a.unread ?? {}).map(([k, n]) => [k, { unreadCount: n }])) as any,
        saveUnreadEntries: (e: any) => { for (const [id, v] of Object.entries<any>(e)) log.push(["unread", id, v.unreadCount]); },
        broadcastToAll: (f: any) => log.push(["broadcast", f.type]),
        purgeFromUiState: (id: string) => { log.push(["purge", id]); return a.purgeError ? { ok: false as const, error: a.purgeError } : { ok: true as const }; },
        restoreInUiState: (id: string) => log.push(["restore", id]),
        parkClaudeSession: (k: string) => log.push(["park", k]),
        stopProcesses: (id: string) => log.push(["stop", id]),
        recordRetirement: (id: string) => log.push(["retire", id]),
        clearRetirement: (id: string) => log.push(["clearRetirement", id]),
        cancelPendingAsk: (k: string, reason: string) => log.push(["cancelAsk", k, reason]),
        announceArchived: (id: string) => log.push(["evidence", id]),
      };
      const bun: any = json(a.reopen ? reopenTopicFully(deps, a.topicId) : archiveTopicFully(deps, a.topicId));
      const topic = a.reopen ? bun : bun?.topic;
      if (topic?.updatedAt) topic.updatedAt = "NOW";
      expect(await rust("archive", { topics, ...a })).toEqual({ result: bun, log });
    });
  }
});

describe("what a chat touched", () => {
  const call = (type: string, filePath: string, extra: Record<string, unknown> = {}) => ({ id: "c", name: type, detail: { type, filePath }, ...extra });

  test("aggregation, kinds and containment", async () => {
    const messages = [
      { timestamp: "2026-01-01T00:00:00Z", toolCalls: [call("edit", "/a"), call("write", "/a"), call("write", "/b"), call("read", "/r"), call("edit", "/err", { error: "x" })] },
      { toolCalls: [call("write", "/a"), call("edit", ""), { name: "x", detail: { type: "shell" } }] },
      { timestamp: "2026-02-01T00:00:00Z", toolCalls: [call("edit", "/b")] },
      { toolCalls: [] }, {},
    ];
    expect(await rust("aggregate", { messages })).toEqual(json(changes.aggregateTouchedFiles(messages as any)));
    for (const kind of ["created", "modified"] as const) for (const xy of [null, "", "??", " D", "A ", " M", "R "]) {
      expect(await rust("refineKind", { kind, xy })).toBe(changes.refineKind(kind, xy));
    }
    for (const target of ["/r/a/b", "/r", "/r/..x", "/rx/a", "/", "/r/a/../../q"]) {
      const resolved = join(target);
      expect(await rust("pathInTree", { root: "/r", target: resolved })).toBe(changes.pathInTree("/r", resolved));
    }
  });

  test("the files of a task range", async () => {
    const tree = fresh("tree");
    writeFileSync(join(tree, "kept.ts"), "");
    const stat = [{ path: "kept.ts", status: "M", additions: 2, deletions: 1 }, { path: "new.bin", status: "A", additions: -1, deletions: -1 }, { path: "docs/README.md", status: "D", additions: 0, deletions: 3 }];
    const touched = [join(tree, "kept.ts"), "kept.ts", join(tree, "new.bin"), "/gone/wt-name/docs/README.md", "docs/./README.md", "../x", "/elsewhere/kept.ts"]
      .map((path, i) => ({ path, kind: "modified" as const, turns: 1, lastAt: `2026-01-0${i + 1}` }));
    for (const t of [{ path: tree }, { name: "wt-name" }, null]) {
      expect(await rust("rangeFiles", { stat, touched, tree: t })).toEqual(json(changes.rangeFiles(stat as any, touched, t)));
    }
  });

  test("a task's topic reads its range", async () => {
    const repo = fresh("taskrepo");
    const wt = join(fresh("wts"), "wt-a");
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { env: gitEnv(), cwd, stdio: "pipe", encoding: "utf8" });
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.email", "t@example.com");
    git(repo, "config", "user.name", "t");
    writeFileSync(join(repo, "a.ts"), "1\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "base");
    git(repo, "worktree", "add", "-q", "-b", "topics/wt-a", wt);
    writeFileSync(join(wt, "a.ts"), "1\n2\n");
    writeFileSync(join(wt, "shell.ts"), "s\n");
    git(wt, "add", "-A");
    git(wt, "commit", "-qm", "work");
    writeFileSync(join(wt, "loose.ts"), "l\n");
    const commit = git(wt, "rev-parse", "HEAD").trim();
    const messages = [{ timestamp: "2026-01-02T00:00:00Z", toolCalls: [call("edit", join(wt, "a.ts")), call("write", "loose.ts"), call("write", "/outside/z")] }];
    const task = { id: "abcdef01", deliveryBranch: "topics/wt-a", deliveryCommit: commit, deliveryFiles: null as number | null, attemptBranch: null };
    const worktree = { absPath: wt, mode: "branch", branchName: "topics/wt-a" };
    const run = async (anchors: any) => {
      const live = anchors.worktree ? { cwd: anchors.worktree.absPath, branch: anchors.worktree.branchName } : null;
      const range = await resolveTaskDiffRange({ taskId: task.id, worktree: live, repoPath: anchors.repoPath, delivery: { branch: anchors.task.deliveryBranch, commit: anchors.task.deliveryCommit } });
      const canned = range
        ? { range, stat: (await gitDiffStat(range.cwd, range.range, { includeUntracked: range.live, untrackedCap: 50 })).stat, revs: await revsOfRange(defaultRunGit, range.cwd, range.range, range.live) }
        : {};
      const bun = json(await changes.computeTopicChanges(wt, messages as any, anchors));
      // With no range, the head revisions are the faked helper's.
      expect(await rust("changes", { cwd: wt, messages, anchors, canned })).toEqual(range ? bun : { ...bun, revs: null });
      return range?.source;
    };
    expect(await run({ task, worktree, repoPath: repo })).toBeDefined();
    git(repo, "worktree", "remove", "--force", wt);
    mkdirSync(wt, { recursive: true });
    await run({ task, worktree: null, repoPath: repo });
    await run({ task: { ...task, deliveryBranch: null, attemptBranch: "topics/wt-a" }, worktree: null, repoPath: repo });
  }, 30_000);

  test("a repository, a folder outside one and no folder", async () => {
    const repo = fresh("repo");
    const git = (...args: string[]) => execFileSync("git", args, { env: gitEnv(), cwd: repo, stdio: "pipe" });
    const bunGit = async () => {
      writeFileSync(join(repo, "mod.ts"), "one\ntwo\n");
      writeFileSync(join(repo, "del.ts"), "x\n");
      writeFileSync(join(repo, "bin.dat"), Buffer.from([0, 1, 2]));
    };
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    const messages = () => [{ timestamp: "2026-01-01T00:00:00Z", toolCalls: [call("write", join(repo, "mod.ts")), call("edit", "del.ts"), call("write", "new.ts"), call("write", "bin.dat"), call("edit", "/outside/x")] }];
    const both = async (cwd: string | null) => {
      // The revisions come from another crate's `revsOfRange`, faked in the driver.
      const bun = json(await changes.computeTopicChanges(cwd, messages() as any));
      expect(await rust("changes", { cwd, messages: messages() })).toEqual({ ...bun, revs: null });
    };
    writeFileSync(join(repo, "new.ts"), "a\n");
    await both(repo); // no commit yet
    await bunGit();
    git("add", "mod.ts", "del.ts", "bin.dat");
    git("commit", "-qm", "base");
    writeFileSync(join(repo, "mod.ts"), "one\nthree\nfour\n");
    writeFileSync(join(repo, "bin.dat"), Buffer.from([0, 9]));
    unlinkSync(join(repo, "del.ts"));
    await both(repo);
    git("checkout", "-q", "--detach");
    await both(repo);
    await both(fresh("plain"));
    await both(null);
  }, 30_000);
});
