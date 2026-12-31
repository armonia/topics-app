/**
 * Moving a chat (card 43ff321b): the server's half. The route answers an agent
 * that moves a chat it does not own with a 403, a person's move nests the
 * chat as an adopted child whose turn reaches the parent like a sub-agent's
 * result, and every move carries the undo that puts the chat back.
 *
 * @covers CHAT-MOVE-01
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { closeDatabase, getDatabase, initDatabase } from "../../scripts/lib/db/db";
import type { AppContext, StoredMessage, Topic } from "../types";
import { createChatMoveRoutes } from "./chat-move";
import { moveChat, type ChatMoveDeps } from "../lib/chat-move";
import { getSubagentBySessionKey, insertSubagent, isAdoptedSubagent } from "../lib/subagent-store";
import { archiveEndedChildChats, configureNativeSubagents, _resetNativeSubagents } from "../lib/native-subagents";
import { recordRetirement } from "../services/retirement";
import { configureSubagentRuntime } from "../lib/subagent-runtime";
import type { SubAgentExitInfo } from "./subagent-exit";
import { recordTurnEnd, recordTurnStart, resetTurnEndRegistry } from "../providers/turn-end-registry";
import { nativeSubagentToolPolicy } from "../lib/subagent-tool-policy";

const AGENT_TOKEN = "c".repeat(64);
let root = "";
let home = "";
const homeBefore = process.env.TOPICS_HOME;

const topics = new Map<string, Topic>();
const messages = new Map<string, StoredMessage[]>();
const saved: Topic[] = [];
const broadcasts: Array<{ type: string; topic?: Topic }> = [];

function topic(id: string, extra: Partial<Topic> = {}): Topic {
  const t = { id, name: `chat ${id}`, slug: id, parentId: null, links: [], sessionKey: `topic:${id}`, createdAt: "2026-12-16T10:00:00.000Z", updatedAt: "2026-12-16T10:00:00.000Z", archived: false, ...extra } as Topic;
  topics.set(id, t);
  return t;
}
const byKey = (sk: string) => [...topics.values()].find((t) => t.sessionKey === sk) ?? null;

function deps(): ChatMoveDeps {
  return {
    db: getDatabase(),
    getTopicById: (id) => topics.get(id) ?? null,
    topicIdsInProject: (path) => [...topics.values()].filter((t) => t.projectPath === path).map((t) => t.id),
    getTopicBySessionKey: byKey,
    saveTopic: (t) => { topics.set(t.id, t); saved.push(t); },
    announce: () => {},
    reopen: (id) => { topics.set(id, { ...topics.get(id)!, archived: false }); },
    isGlobalCoordinator: (sk) => sk === "topic:coordinator",
    cwdOf: () => root,
  };
}

function ctx(): AppContext {
  return {
    db: getDatabase(),
    json: (data: unknown, status = 200) => Response.json(data, { status }),
    readJSON: async (req: Request) => req.json(),
    matchRoute: (pathname: string, pattern: string) => {
      const a = pathname.split("/"), b = pattern.split("/");
      if (a.length !== b.length) return null;
      const out: Record<string, string> = {};
      for (let i = 0; i < a.length; i++) {
        if (b[i]!.startsWith(":")) out[b[i]!.slice(1)] = a[i]!;
        else if (a[i] !== b[i]) return null;
      }
      return out;
    },
    getTopicById: (id: string) => topics.get(id) ?? null,
    getTopicBySessionKey: byKey,
    saveSingleTopic: (t: Topic) => { topics.set(t.id, t); saved.push(t); },
    broadcastToAll: (m: { type: string; topic?: Topic }) => { broadcasts.push(m); },
    resolveTopicCwd: () => root,
    resolveProjectPath: () => null,
  } as unknown as AppContext;
}

/** What the interface sends on a person's gesture (`client/src/lib/chatMove.ts`). */
const PERSON = { "X-Topics-Action-Origin": "interface" };

async function call(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const router = createChatMoveRoutes(ctx());
  const req = new Request(`http://x${path}`, { method: path.endsWith("move-grant") ? "PUT" : "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const url = new URL(req.url);
  return (await router(req, url, url.pathname, req.method))!;
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "chat-move-"))); // the route answers canonical paths
  home = join(root, "home");
  mkdirSync(home);
  writeFileSync(join(home, "daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token: AGENT_TOKEN, startedAt: "x" }));
  process.env.TOPICS_HOME = home;
  initDatabase(resolve(import.meta.dir, "../.."), root);
});

afterAll(() => {
  try { closeDatabase(); } catch { /* setup may have failed */ }
  if (homeBefore === undefined) delete process.env.TOPICS_HOME;
  else process.env.TOPICS_HOME = homeBefore;
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  const db = getDatabase();
  db.run("DELETE FROM subagents");
  db.run("DELETE FROM chat_move_grants");
  topics.clear(); messages.clear(); saved.length = 0; broadcasts.length = 0;
  topic("hand"); topic("coord"); topic("other");
});

afterEach(() => {
  configureNativeSubagents(null);
  _resetNativeSubagents();
  resetTurnEndRegistry();
});

describe("who may move a chat", () => {
  test("an agent that moves a chat not its own, without permission, gets 403 from the route", async () => {
    const res = await call("/api/sessions/topic%3Acoord/move-chat", { topicId: "hand", parent: "topic:coord" }, { "x-daemon-token": AGENT_TOKEN });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("chat_move_forbidden");
    expect(getSubagentBySessionKey(getDatabase(), "topic:hand")).toBeNull();
    // The interface door says the same to an agent credential.
    const viaTopic = await call("/api/topics/hand/move", { parent: "coord", callerSessionKey: "topic:coord" }, { "x-daemon-token": AGENT_TOKEN });
    expect(viaTopic.status).toBe(403);
  });

  test("the interface door: a bare request with no credential and no interface mark is not a person", async () => {
    const res = await call("/api/topics/hand/move", { parent: "topic:coord" });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("person_only");
  });

  test("the agents' door needs the agent credential at all", async () => {
    expect((await call("/api/sessions/topic%3Acoord/move-chat", { topicId: "hand", parent: "topic:coord" })).status).toBe(401);
  });

  test("an agent cannot grant itself, a person can; with the grant the same move passes", async () => {
    expect((await call("/api/sessions/topic%3Acoord/move-grant", { granted: true }, { "x-daemon-token": AGENT_TOKEN })).status).toBe(403);
    // No credential and no interface mark is an agent's bare curl, not a person.
    expect((await call("/api/sessions/topic%3Acoord/move-grant", { granted: true })).status).toBe(403);
    expect((await call("/api/sessions/topic%3Acoord/move-grant", { granted: true }, { "X-Topics-Action-Origin": "interface", "x-daemon-token": AGENT_TOKEN })).status).toBe(403);
    expect((await call("/api/sessions/topic%3Acoord/move-grant", { granted: true }, { "X-Topics-Action-Origin": "interface" })).status).toBe(200);
    const res = await call("/api/sessions/topic%3Acoord/move-chat", { topicId: "hand", parent: "topic:coord" }, { "x-daemon-token": AGENT_TOKEN });
    expect(res.status).toBe(200);
    expect(getSubagentBySessionKey(getDatabase(), "topic:hand")?.parentSessionKey).toBe("topic:coord");
  });

  test("an agent moves what is its own: a chat below it, and itself", () => {
    expect(moveChat(deps(), { kind: "person", label: "human" }, "hand", { parent: "coord" }).ok).toBe(true);
    // `hand` is coord's now: coord may hand it to `other`? No, `other` is not coord's.
    expect(moveChat(deps(), { kind: "agent", sessionKey: "topic:coord" }, "hand", { parent: "other" })).toMatchObject({ ok: false, status: 403 });
    // But it may detach it, and place it back under itself.
    expect(moveChat(deps(), { kind: "agent", sessionKey: "topic:coord" }, "hand", { parent: null }).ok).toBe(true);
    // A chat is its own: it may move itself into a project, not under a chat that is not its own.
    expect(moveChat(deps(), { kind: "agent", sessionKey: "topic:other" }, "other", { parent: "coord" })).toMatchObject({ ok: false, status: 403 });
    mkdirSync(join(root, "p2"), { recursive: true });
    expect(moveChat(deps(), { kind: "agent", sessionKey: "topic:other" }, "other", { projectPath: join(root, "p2") }).ok).toBe(true);
  });

  test("a person moves anything, but never under itself, below itself, under an archived chat, nor the coordinator", () => {
    const person = { kind: "person" as const, label: "human" };
    expect(moveChat(deps(), person, "hand", { parent: "hand" })).toMatchObject({ ok: false, status: 400 });
    expect(moveChat(deps(), person, "hand", { parent: "coord" }).ok).toBe(true);
    expect(moveChat(deps(), person, "coord", { parent: "hand" })).toMatchObject({ ok: false, status: 400, code: "circular" });
    topic("old", { archived: true });
    expect(moveChat(deps(), person, "other", { parent: "old" })).toMatchObject({ ok: false, status: 409 });
    topic("coordinator");
    expect(moveChat(deps(), person, "coordinator", { parent: "hand" })).toMatchObject({ ok: false, status: 403 });
  });
});

describe("an adopted chat", () => {
  test("nests, keeps the person's tools, and its turn reaches the parent as a sub-agent result; it is not archived", async () => {
    const results: SubAgentExitInfo[] = [];
    configureSubagentRuntime({
      liveChildren: () => [], adoptTranscriptId: () => {}, readLines: async () => null, branchOf: () => null,
      park: () => false, broadcast: () => {}, handler: () => (info) => { results.push(info); },
    });
    configureNativeSubagents({
      route: async () => new Response(null, { status: 200 }),
      isBusy: () => false,
      getTopicBySessionKey: byKey,
      saveTopic: (t) => { topics.set(t.id, t); saved.push(t); },
      loadMessages: (sk) => messages.get(sk) ?? [],
      engineReady: () => true,
      stopOrphanServers: () => { throw new Error("an adopted chat's commands are its person's"); },
    });
    const moved = moveChat(deps(), { kind: "person", label: "human" }, "hand", { parent: "coord" });
    expect(moved).toMatchObject({ ok: true, undo: { parent: null } });
    const adopted = getSubagentBySessionKey(getDatabase(), "topic:hand");
    expect(adopted && isAdoptedSubagent(getDatabase(), adopted.id)).toBe(true);
    expect(nativeSubagentToolPolicy("topic:hand")).toBeNull();

    messages.set("topic:hand", [
      { id: "u1", role: "user", content: "check the build", timestamp: "2026-12-16T10:01:00.000Z" },
      { id: "a1", role: "assistant", content: "the build is green", timestamp: "2026-12-16T10:01:05.000Z" },
    ]);
    recordTurnStart("topic:hand", "u1", { byPerson: true, key: null });
    recordTurnEnd("topic:hand", { end: "end_turn", turnId: "u1" });
    for (let i = 0; i < 100 && results.length === 0; i++) await new Promise((r) => setTimeout(r, 10));

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ parentSessionKey: "topic:coord", childId: "hand", outcome: { status: "completed", text: "the build is green" } });
    expect(saved.some((t) => t.id === "hand" && t.archived)).toBe(false);
    expect(getSubagentBySessionKey(getDatabase(), "topic:hand")?.state).toBe("retired");
  });

  test("detach, then the undo puts it back under the same parent; messages and session key never touched", () => {
    const person = { kind: "person" as const, label: "human" };
    moveChat(deps(), person, "hand", { parent: "coord" });
    const detached = moveChat(deps(), person, "hand", { parent: null });
    expect(detached).toMatchObject({ ok: true, changed: true, undo: { parent: "topic:coord" } });
    expect(getSubagentBySessionKey(getDatabase(), "topic:hand")).toBeNull();
    expect(topics.get("hand")?.sessionKey).toBe("topic:hand");
    const back = moveChat(deps(), person, "hand", (detached as { undo: { parent: string } }).undo);
    expect(back.ok).toBe(true);
    expect(getSubagentBySessionKey(getDatabase(), "topic:hand")?.parentSessionKey).toBe("topic:coord");
  });

  test("a child at work for its parent is not detached", () => {
    const db = getDatabase();
    insertSubagent(db, { id: "kid", parentSessionKey: "topic:coord", name: "kid", model: null, agentType: null, effort: null, promptSnippet: null, cwd: root, branch: null, claudeSessionId: null, createdAt: new Date().toISOString(), runtime: "topics", sessionKey: "topic:kid" });
    topic("kid");
    expect(moveChat(deps(), { kind: "person", label: "human" }, "kid", { parent: null })).toMatchObject({ ok: false, status: 409, code: "chat_at_work" });
    // Another parent is fine: its results follow it.
    expect(moveChat(deps(), { kind: "person", label: "human" }, "kid", { parent: "other" }).ok).toBe(true);
    expect(getSubagentBySessionKey(db, "topic:kid")?.parentSessionKey).toBe("topic:other");
  });

  // 29/12: a channel's chat is closed between messages, and its agent put a child at work in a project it had just made.
  test("a child at work, under a closed parent it keeps, is listed in the registered project it already works in", () => {
    const db = getDatabase();
    const made = join(root, "made");
    mkdirSync(made, { recursive: true });
    topic("channel", { archived: true });
    topic("worker", { projectPath: made, subagentOf: "topic:channel" });
    insertSubagent(db, { id: "worker", parentSessionKey: "topic:channel", name: "worker", model: null, agentType: null, effort: null, promptSnippet: null, cwd: made, branch: null, claudeSessionId: null, createdAt: new Date().toISOString(), runtime: "topics", sessionKey: "topic:worker" });
    const owner = { kind: "agent" as const, sessionKey: "topic:channel" };
    const move = () => moveChat(deps(), owner, "worker", { parent: "channel", projectPath: made });
    expect(move()).toMatchObject({ ok: true, changed: false });
    expect(topics.get("worker")?.listed ?? false).toBe(false);
    db.run("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('made', 'Made', 'made', ?, 'x', 'x')", [made]);
    expect(move()).toMatchObject({ ok: true, changed: true });
    expect(topics.get("worker")?.listed).toBe(true);
    expect(getSubagentBySessionKey(db, "topic:worker")?.parentSessionKey).toBe("topic:channel");
    // A closed parent it does not have is still refused.
    topic("closed", { archived: true });
    expect(moveChat(deps(), { kind: "person", label: "human" }, "worker", { parent: "closed" })).toMatchObject({ ok: false, code: "parent_archived" });
  });

  test("a sub-agent archived at the end of its turn, moved into a project, is open and listed there", async () => {
    configureSubagentRuntime({
      liveChildren: () => [], adoptTranscriptId: () => {}, readLines: async () => null, branchOf: () => null,
      park: () => false, broadcast: () => {}, handler: () => () => {},
    });
    configureNativeSubagents({
      route: async () => new Response(null, { status: 200 }),
      isBusy: () => false,
      getTopicBySessionKey: byKey,
      saveTopic: (t) => { topics.set(t.id, t); saved.push(t); },
      loadMessages: (sk) => messages.get(sk) ?? [],
      engineReady: () => true,
      archive: (t) => { topics.set(t.id, { ...t, archived: true }); recordRetirement(getDatabase(), "topic", t.id, new Date().toISOString(), "subagent-end"); },
    });
    const db = getDatabase();
    const project = join(root, "followed");
    mkdirSync(project, { recursive: true });
    insertSubagent(db, { id: "kid", parentSessionKey: "topic:coord", name: "kid", model: null, agentType: null, effort: null, promptSnippet: null, cwd: root, branch: null, claudeSessionId: null, createdAt: new Date().toISOString(), runtime: "topics", sessionKey: "topic:kid" });
    topic("kid");
    messages.set("topic:kid", [
      { id: "k1", role: "user", content: "study it", timestamp: "2026-12-22T18:39:02.000Z" },
      { id: "k2", role: "assistant", content: "studied", timestamp: "2026-12-22T18:39:11.000Z" },
    ]);
    recordTurnStart("topic:kid", "k1", { byPerson: false, key: null });
    recordTurnEnd("topic:kid", { end: "end_turn", turnId: "k1" });
    for (let i = 0; i < 100 && !topics.get("kid")?.archived; i++) await new Promise((r) => setTimeout(r, 10));
    expect(topics.get("kid")?.archived).toBe(true);
    db.run("UPDATE subagents SET pending_results = NULL WHERE id = 'kid'"); // the parent read the result

    const res = await call("/api/sessions/topic%3Acoord/move-chat", { topicId: "kid", projectPath: project }, { "x-daemon-token": AGENT_TOKEN });
    expect(res.status).toBe(200);
    expect(topics.get("kid")).toMatchObject({ archived: false, listed: true, projectPath: project });
    // Without this the boot's reconcile would close it again.
    expect(db.query("SELECT 1 FROM retirements WHERE kind = 'topic' AND ref_id = 'kid'").get()).toBeNull();
    // Nobody's child any more: the hourly sweep of ended children leaves it alone.
    expect(archiveEndedChildChats(Date.now() + 48 * 3_600_000)).toBe(0);
    expect(topics.get("kid")?.archived).toBe(false);
  });

  test("a chat that was nobody's child and its person archived stays archived when moved", () => {
    topic("shelved", { archived: true });
    mkdirSync(join(root, "p3"), { recursive: true });
    expect(moveChat(deps(), { kind: "person", label: "human" }, "shelved", { projectPath: join(root, "p3") }).ok).toBe(true);
    expect(topics.get("shelved")?.archived).toBe(true);
  });

  test("a chat moved into a project with no other chat is listed there", () => {
    topic("lone");
    const project = join(root, "p4");
    mkdirSync(project, { recursive: true });
    expect(moveChat(deps(), { kind: "person", label: "human" }, "lone", { projectPath: project }).ok).toBe(true);
    expect(topics.get("lone")).toMatchObject({ projectPath: project, listed: true });
  });

  test("into another project: it leaves its parent and shows there; the undo restores both", async () => {
    const person = { kind: "person" as const, label: "human" };
    moveChat(deps(), person, "hand", { parent: "coord" });
    const project = join(root, "proj");
    mkdirSync(project, { recursive: true });
    const res = await call("/api/topics/hand/move", { projectPath: project }, PERSON);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { undo: { parent: string | null; projectPath: string | null } };
    expect(topics.get("hand")?.projectPath).toBe(project);
    expect(getSubagentBySessionKey(getDatabase(), "topic:hand")).toBeNull();
    expect(body.undo).toEqual({ parent: "topic:coord", projectPath: null });
    expect(broadcasts.some((b) => b.type === "topic:updated" && b.topic?.id === "hand")).toBe(true);
    expect((await call("/api/topics/hand/move", { projectPath: join(root, "missing") })).status).toBe(400);
  });
});
