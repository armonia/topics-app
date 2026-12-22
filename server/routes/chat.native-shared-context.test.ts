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

describe("the shared context of a live native chat", () => {
  test("MEMORY.md edited between two turns: same system prompt byte for byte, the edit in the message", async () => {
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

    const sessionKey = "topic:native-shared";
    const now = new Date().toISOString();
    ctx.saveSingleTopic({
      id: "native-shared", name: "shared", slug: "shared", parentId: null, links: [],
      sessionKey, color: "#5865f2", icon: "MessageSquare", createdAt: now, updatedAt: now,
      archived: false, provider: "topics", projectPath: WORKSPACE,
    } as Topic);

    const index = join(claudeMemoryDir(WORKSPACE, HOME), "MEMORY.md");
    mkdirSync(claudeMemoryDir(WORKSPACE, HOME), { recursive: true });
    writeFileSync(index, "- INDEX-BEFORE\n");

    const bodies: Body[] = [];
    globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Body;
      if (body.messages) bodies.push(body);
      return new Response(answer, { status: 200 });
    }) as unknown as typeof fetch;

    const turn = async (text: string): Promise<Body> => {
      const url = new URL("http://topics.test/api/chat");
      const req = new Request(url.toString(), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionKey, messages: [{ role: "user", content: text }] }),
      });
      const resp = await chat(req, url, "/api/chat", "POST");
      expect(resp?.status).toBe(200);
      const reader = resp!.body!.getReader();
      while (!(await reader.read()).done) { /* drain the turn's frames */ }
      return bodies.at(-1)!;
    };
    const lastMessage = (b: Body) => JSON.stringify(b.messages.at(-1));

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
});
