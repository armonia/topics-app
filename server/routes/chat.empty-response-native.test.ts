/**
 * The REAL native provider behind the real chat route. The route records an
 * empty response inside `onDone`; the engine's loop returns afterwards with its
 * own `end_turn`, which must not replace it.
 * @covers CHAT-EMPTY-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { setupTestDataDir, createTestAppContext, cleanupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { createChatRouter } from "./chat";
import { NativeProvider } from "../providers/native/provider";
import { takeTurnEnd } from "../providers/turn-end-registry";
import type { Topic } from "../types";

const ROOT = testTmpDir("chat-empty-response-native");
const REAL_HOME = process.env.HOME;
const realFetch = globalThis.fetch;
let home: string;
let workspace: string;

const thinkingOnly = [
  { type: "message_start", message: { usage: { input_tokens: 10 } } },
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hm" } },
  { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
].map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");

beforeAll(() => {
  setupTestDataDir(`${ROOT}/data`);
  home = mkdtempSync(join(tmpdir(), "native-empty-home-"));
  workspace = mkdtempSync(join(tmpdir(), "native-empty-ws-"));
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(
    join(home, ".claude", ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: "fake-but-fresh", refreshToken: "r", expiresAt: Date.now() + 3_600_000 } }),
  );
  process.env.HOME = home;
  globalThis.fetch = (async () => new Response(thinkingOnly, { status: 200 })) as unknown as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
  if (REAL_HOME === undefined) delete process.env.HOME; else process.env.HOME = REAL_HOME;
  for (const d of [home, workspace]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* scratch */ } }
  cleanupTestDataDir(ROOT);
});

describe("an empty response on the native engine", () => {
  test("stays recorded as an error after the engine's loop returns", async () => {
    const ctx = await createTestAppContext();
    const provider = new NativeProvider({ type: "native", defaultWorkspace: workspace, model: "claude-haiku-4-5-20251001" });
    const router = createChatRouter(ctx, {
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
      WORKSPACE_DIR: workspace,
    } as never);
    const sessionKey = "topic:native-empty";
    ctx.saveSingleTopic({
      id: "t-native-empty", name: "empty", slug: "empty", parentId: null, links: [],
      sessionKey, color: "#5865f2", icon: "MessageSquare",
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      archived: false, provider: "native",
    } as Topic);

    const url = new URL("http://topics.test/api/chat");
    const resp = await router(new Request(url.toString(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionKey, messages: [{ role: "user", content: "ciao" }] }),
    }), url, "/api/chat", "POST");
    await resp!.text(); // the stream closes when the turn does
    await Bun.sleep(100);

    expect(takeTurnEnd(sessionKey)).toMatchObject({ end: "error", detail: "empty response: no text and no tool call" });
  });
});
