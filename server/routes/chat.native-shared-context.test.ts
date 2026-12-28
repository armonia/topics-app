/**
 * A live native chat keeps its system prompt when a shared document changes:
 * the new text travels in the message, so the cached history survives.
 *
 * Goes through the real chat route and the real native provider, against a
 * stubbed API.
 * @covers CTX-STABLE-02
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "fs";
import * as os from "os";
import { join } from "path";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { createChatRouter } from "./chat";
import { NativeProvider } from "../providers/native/provider";
import { claudeMemoryDir } from "../lib/native-parity";
import { markInlineSent } from "../context/inline-sent-state";
import type { Topic } from "../types";

const ROOT = testTmpDir("chat-native-shared-context");
const HOME = join(ROOT, "home");
const WORKSPACE = join(ROOT, "ws");
const REAL_HOME = process.env.HOME;
const realFetch = globalThis.fetch;
// `os.homedir()` ignores `HOME` on macOS: the spy keeps rules, skills and the
// memory index inside the test's folder.
const homeSpy = spyOn(os, "homedir").mockImplementation(() => HOME);

const answer = [
  { type: "message_start", message: { usage: { input_tokens: 10 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
].map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");

type Body = { system?: Array<{ text: string }>; messages: Array<{ content: unknown }> };

beforeAll(() => {
  setupTestDataDir(`${ROOT}/data`);
  mkdirSync(join(HOME, ".claude"), { recursive: true });
  mkdirSync(WORKSPACE, { recursive: true });
  writeFileSync(
    join(HOME, ".claude", ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: "fake-but-fresh", refreshToken: "r", expiresAt: Date.now() + 3_600_000 } }),
  );
  process.env.HOME = HOME;
});

afterAll(() => {
  globalThis.fetch = realFetch;
  homeSpy.mockRestore();
  if (REAL_HOME === undefined) delete process.env.HOME; else process.env.HOME = REAL_HOME;
  cleanupTestDataDir(ROOT);
});

/** The API's "context is full" answer: the engine compacts and redoes the round. */
const tooLong = () => new Response(
  JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 30000 tokens > 20000 maximum" } }),
  { status: 400 },
);

/** A native chat on the real route, over a stubbed API, with its own memory index. */
async function openChat(id: string) {
  const ctx = await createTestAppContext();
  const provider = new NativeProvider({ type: "native", defaultWorkspace: WORKSPACE, model: "claude-haiku-4-5-20251001" });
  const chat = createChatRouter(ctx, {
    resolveProvider: () => provider,
    detectLocalhostAutoNav: () => {},
    bindTopicToProject: () => {},
    resolveProjectRef: () => null,
    getProjectIdForTopic: () => null,
    getWorkspaceProjects: () => [],
    autoBindProject: () => {},
    watchSessionForSubagents: () => {},
    updateUnreadCount: () => {},
    browserNavigatedTopics: new Set<string>(),
    WORKSPACE_DIR: WORKSPACE,
  } as never);

  const sessionKey = `topic:${id}`;
  const now = new Date().toISOString();
  ctx.saveSingleTopic({
    id, name: id, slug: id, parentId: null, links: [],
    sessionKey, color: "#5865f2", icon: "MessageSquare", createdAt: now, updatedAt: now,
    archived: false, provider: "topics", projectPath: WORKSPACE,
  } as Topic);

  const index = join(claudeMemoryDir(WORKSPACE, HOME), "MEMORY.md");
  mkdirSync(claudeMemoryDir(WORKSPACE, HOME), { recursive: true });
  writeFileSync(index, "- INDEX-BEFORE\n");

  const bodies: Body[] = [];
  /** When set, the next request is refused as too long, after `meanwhile` ran. */
  let overflow: { meanwhile?: () => void } | null = null;
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Body;
    if (body.messages) bodies.push(body);
    if (overflow && body.messages) {
      overflow.meanwhile?.();
      overflow = null;
      return tooLong();
    }
    return new Response(answer, { status: 200 });
  }) as unknown as typeof fetch;

  const turn = async (text: string, extra: Record<string, unknown> = {}): Promise<Body> => {
    const url = new URL("http://topics.test/api/chat");
    const req = new Request(url.toString(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionKey, messages: [{ role: "user", content: text }], ...extra }),
    });
    const resp = await chat(req, url, "/api/chat", "POST");
    expect(resp?.status).toBe(200);
    const reader = resp!.body!.getReader();
    while (!(await reader.read()).done) { /* drain the turn's frames */ }
    return bodies.at(-1)!;
  };
  
  const compactions = () => (ctx.db.prepare("SELECT COUNT(*) AS n FROM compaction_markers WHERE session_key = ?")
    .get(sessionKey) as { n: number }).n;
  /** Turns heavy enough for a compaction to have something to drop. */
  const fill = async () => { for (let i = 0; i < 5; i++) await turn(`filler ${i} ${"x".repeat(20_000)}`); };
  const overflowOnce = (meanwhile?: () => void) => { overflow = { meanwhile }; };
  /** What an hour without turns does to the session (`sweepIdleSessions`). */
  const leaveMemory = () => (provider as unknown as { sessions: Map<string, unknown> }).sessions.delete(sessionKey);
  return { turn, index, compactions, fill, overflowOnce, leaveMemory };
}

const lastMessage = (b: Body) => JSON.stringify(b.messages.at(-1));

/** More other chats than the sent-state tracks (256). */
const otherChats = (tag: string, from = 0, to = 300) => {
  for (let i = from; i < to; i++) markInlineSent(`topic:${tag}-${i}`, "other#0", [{ slot: "template", hash: "x" }]);
};

describe("the shared context of a live native chat", () => {
  test("MEMORY.md edited between two turns: same system prompt byte for byte, the edit in the message", async () => {
    const { turn, index } = await openChat("native-shared");

    const first = await turn("first");
    expect(JSON.stringify(first.system)).toContain("INDEX-BEFORE");
    expect(lastMessage(first)).not.toContain("INDEX-BEFORE");

    writeFileSync(index, "- INDEX-AFTER\n");
    const second = await turn("second");
    expect(JSON.stringify(second.system)).toBe(JSON.stringify(first.system));
    expect(lastMessage(second)).toContain("INDEX-AFTER");

    const third = await turn("third");
    expect(JSON.stringify(third.system)).toBe(JSON.stringify(first.system));
    expect(lastMessage(third)).not.toContain("INDEX-AFTER");
  });

  test("a compaction, then a lean resume: the system prompt still holds the documents", async () => {
    const { turn, index, compactions, fill, overflowOnce } = await openChat("native-compacted");
    writeFileSync(index, "- INDEX-KEPT\n");

    const first = await turn("first");
    await fill();
    overflowOnce();
    await turn("the turn that overflows");
    expect(compactions()).toBe(1);

    const resumed = await turn("carry on", { contextMode: "lean" });
    expect(JSON.stringify(resumed.system)).toBe(JSON.stringify(first.system));
    expect(lastMessage(resumed)).not.toContain("no longer in effect");

    const full = await turn("a full turn again");
    expect(JSON.stringify(full.system)).toBe(JSON.stringify(first.system));
    expect(lastMessage(full)).not.toContain("INDEX-KEPT");
  });

  test("A, then B, then C during a turn that compacts: no older version is the latest one", async () => {
    const { turn, index, compactions, fill, overflowOnce } = await openChat("native-abc");
    writeFileSync(index, "- VERSION-A\n");
    const first = await turn("first");
    await fill();

    writeFileSync(index, "- VERSION-B\n");
    overflowOnce(() => writeFileSync(index, "- VERSION-C\n"));
    await turn("second");
    expect(compactions()).toBe(1);

    const third = await turn("third");
    expect(JSON.stringify(third.system)).toBe(JSON.stringify(first.system));
    expect(lastMessage(third)).toContain("VERSION-C");
  });

  test("a chat that keeps working is not the one dropped when 300 others pass", async () => {
    const { turn, index } = await openChat("native-busy");
    writeFileSync(index, "- VERSION-A\n");
    const first = await turn("first");
    writeFileSync(index, "- VERSION-B\n");
    await turn("second");

    otherChats("busy", 0, 200);
    await turn("still working");
    otherChats("busy", 200, 300);

    writeFileSync(index, "- VERSION-C\n");
    const last = await turn("third");
    expect(JSON.stringify(last.system)).toBe(JSON.stringify(first.system));
    expect(lastMessage(last)).toContain("VERSION-C");
  });

  test("a chat left idle past 300 others resumes with the current version last", async () => {
    const { turn, index } = await openChat("native-idle");
    writeFileSync(index, "- VERSION-A\n");
    await turn("first");
    writeFileSync(index, "- VERSION-B\n");
    await turn("second");

    otherChats("idle");
    writeFileSync(index, "- VERSION-C\n");
    const resumed = await turn("back again");
    expect(lastMessage(resumed)).toContain("VERSION-C");

    // And again: the correction is remembered after the state was rebuilt.
    otherChats("idle-again");
    writeFileSync(index, "- VERSION-D\n");
    const again = await turn("back once more");
    expect(lastMessage(again)).toContain("VERSION-D");
  });

  test("a lean resume of a forgotten chat does not lose the correction", async () => {
    const { turn, index } = await openChat("native-idle-lean");
    writeFileSync(index, "- VERSION-A\n");
    await turn("first");
    writeFileSync(index, "- VERSION-B\n");
    await turn("second");

    otherChats("lean");
    writeFileSync(index, "- VERSION-C\n");
    // Forgotten, the lean turn is a whole one: the correction travels with it.
    const resumed = await turn("carry on", { contextMode: "lean" });
    expect(lastMessage(resumed)).toContain("VERSION-C");
    const full = await turn("a full turn");
    expect(JSON.stringify(full.messages)).toContain("VERSION-C");
  });

  test("a lean resume of a session that left memory brings the documents back", async () => {
    const { turn, index, leaveMemory } = await openChat("native-left");
    writeFileSync(index, "- INDEX-OF-THE-CARD\n");
    await turn("first");
    const held = await turn("carry on", { contextMode: "lean" });
    expect(JSON.stringify(held.system)).toContain("INDEX-OF-THE-CARD");
    expect(lastMessage(held)).not.toContain("INDEX-OF-THE-CARD");

    expect(leaveMemory()).toBe(true);
    const resumed = await turn("carry on", { contextMode: "lean" });
    expect(JSON.stringify(resumed.system)).toContain("INDEX-OF-THE-CARD");
  });
});
