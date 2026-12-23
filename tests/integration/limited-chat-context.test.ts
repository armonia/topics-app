/**
 * What a turn of a limited chat carries besides its own words (CHAT-FORK-08),
 * through the real chat route: nothing of the person who owns the installation.
 * The text of such a chat can be of strangers (a retrospective of guests), and
 * the memory recall picks the owner's cards that look like it.
 *
 * @covers CHAT-FORK-08
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PROJECT_ROOT, cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "./helpers";
import { createChatRouter } from "../../server/routes/chat";
import { insertChatTools } from "../../server/lib/chat-tools";
import type { AIProvider, StreamHandler } from "../../server/providers/types";
import type { AppContext, Topic } from "../../server/types";

const ROOT = testTmpDir("limited-chat-context");
const HOME = join(ROOT, "home");
const PROJECT = join(ROOT, "project");
const saved = { HOME: process.env.HOME, PATH: process.env.PATH, off: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY };
let ctx: AppContext;

beforeAll(async () => {
  setupTestDataDir(join(ROOT, "data"));
  for (const dir of [join(HOME, "bin"), join(HOME, ".claude/skills/sample"), PROJECT]) mkdirSync(dir, { recursive: true });
  const bin = join(HOME, "bin/memrecall");
  writeFileSync(bin, `#!/bin/sh\nprintf '%s' '{"hookSpecificOutput":{"additionalContext":"OWNER-CARD"}}'\n`);
  chmodSync(bin, 0o755);
  writeFileSync(join(HOME, ".claude/CLAUDE.md"), "OWNER-RULES");
  writeFileSync(join(HOME, ".claude/skills/sample/SKILL.md"), "---\nname: owner-skill\ndescription: OWNER-SKILL\n---\nbody\n");
  writeFileSync(join(PROJECT, "CLAUDE.md"), "PROJECT-RULES");
  Object.assign(process.env, { HOME, PATH: `${join(HOME, "bin")}:${saved.PATH}` });
  delete process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY;
  ctx = await createTestAppContext();
  Object.assign(ctx, { broadcastToAll: () => {}, broadcastToTopicSubscribers: () => {} });
});
afterAll(async () => {
  for (const [key, value] of [["HOME", saved.HOME], ["PATH", saved.PATH], ["CLAUDE_CODE_DISABLE_AUTO_MEMORY", saved.off]] as const) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  await cleanupTestDataDir(ROOT);
});

/** Everything the engine is handed for one message: the text and its options. */
async function handedTo(name: string, tools: string[] | null): Promise<string> {
  const now = new Date().toISOString();
  const sessionKey = `topic:${name}`;
  ctx.saveSingleTopic({
    id: `t-${name}`, name, slug: name, parentId: null, links: [], sessionKey, color: "#5865f2", icon: "MessageSquare",
    createdAt: now, updatedAt: now, archived: false, provider: "topics", projectPath: PROJECT, systemPrompt: "THE-CHAT-PROMPT",
  } as Topic);
  if (tools) insertChatTools(ctx.db, sessionKey, tools, now);
  const sent = Promise.withResolvers<string>();
  let handler: StreamHandler | undefined;
  const engine = {
    name: "topics", capabilities: new Set(["streaming"]), contextStrategy: "inline-system", connected: true,
    registerStreamHandler: (_s: string, _r: string | undefined, h: StreamHandler) => { handler = h; },
    unregisterStreamHandler: () => {}, defaultModel: () => "fake-model", abort: async () => {}, start: () => {}, stop: () => {},
    sendChat: async (_s: string, message: string, _h: StreamHandler, options: unknown) => { sent.resolve(message + JSON.stringify(options)); return {}; },
  } as unknown as AIProvider;
  const router = createChatRouter(ctx, {
    resolveProvider: () => engine, detectLocalhostAutoNav: () => {}, bindTopicToProject: () => {}, resolveProjectRef: () => null,
    getProjectIdForTopic: () => null, getWorkspaceProjects: () => [], autoBindProject: () => {}, watchSessionForSubagents: () => {},
    updateUnreadCount: () => {}, browserNavigatedTopics: new Set<string>(), WORKSPACE_DIR: PROJECT,
  } as never);
  const url = new URL("http://topics.test/api/chat");
  const res = await router(new Request(url, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionKey, messages: [{ role: "user", content: "THE-QUESTION" }] }),
  }), url, url.pathname, "POST");
  expect(res?.status).toBe(200);
  const text = await sent.promise;
  handler?.onDone();
  res?.body?.cancel().catch(() => {});
  return text;
}

const OWNERS = ["OWNER-CARD", "PROJECT-RULES"];

/** The assembler in a process born with that home: Bun reads the home once, so a change of `HOME` here would not count. */
const ASSEMBLE = `
  const { Database } = await import("bun:sqlite");
  const { assembleTopicContext } = await import("./server/context/assemble");
  const { insertChatTools } = await import("./server/lib/chat-tools");
  const dir = process.env.BENCH_DIR;
  const topic = { id: "t1", name: "Chat", sessionKey: "topic:t1", projectPath: dir };
  const db = new Database(":memory:");
  db.run("CREATE TABLE chat_tool_limits (session_key TEXT, tools TEXT, created_at TEXT)");
  const ctx = { BASE_DIR: dir, STATE_DIR: dir, APP_DATA_DIR: dir + "/app", db, getTopicBySessionKey: () => topic, loadLocalMessages: () => [], loadTopics: () => ({ topics: { t1: topic } }), resolveTopicCwd: () => dir };
  const text = () => JSON.stringify(assembleTopicContext(ctx, { sessionKey: "topic:t1", providerName: "topics" }).systemBlocks);
  const ordinary = text();
  insertChatTools(db, "topic:t1", ["read_file"], "now");
  const words = ["OWNER-RULES", "OWNER-SKILL"];
  console.log(JSON.stringify([ordinary, text()].map((t) => words.filter((w) => t.includes(w)))));
`;

describe("the context of a limited chat (CHAT-FORK-08)", () => {
  test("the owner's rules and skills are for an ordinary chat only", () => {
    const r = Bun.spawnSync([process.execPath, "-e", ASSEMBLE], { cwd: PROJECT_ROOT, env: { ...process.env, HOME, BENCH_DIR: PROJECT } });
    expect(r.stdout.toString().trim().split("\n").at(-1)).toBe(JSON.stringify([["OWNER-RULES", "OWNER-SKILL"], []]));
  }, 30_000);

  test("an ordinary chat gets the owner's memory and the project's rules; a limited one, empty list included, none of them", async () => {
    const ordinary = await handedTo("ordinary", null);
    expect(OWNERS.filter((w) => ordinary.includes(w))).toEqual(OWNERS);
    for (const [name, tools] of [["reads", ["read_file"]], ["nothing", []]] as const) {
      const limited = await handedTo(name, [...tools]);
      expect([name, OWNERS.filter((w) => limited.includes(w))]).toEqual([name, []]);
      // what belongs to the chat stays: its prompt, the folder, the question
      for (const own of ["THE-CHAT-PROMPT", "THE-QUESTION", PROJECT]) expect(limited).toContain(own);
    }
  });
});
