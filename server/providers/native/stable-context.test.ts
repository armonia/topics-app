/**
 * The context shared by every chat on a project goes in the SYSTEM prompt, so a
 * second chat reads it from the prompt cache instead of writing it again.
 *
 * Drives the REAL provider against a stubbed API and reads what it sent.
 * @covers CTX-STABLE-02
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { NativeProvider } from "./provider";
import { configureNativeHistorySource } from "./history-rehydrate";
import type { StreamHandler } from "../types";

const REAL_HOME = process.env.HOME;
const realFetch = globalThis.fetch;
const CONTEXT = "Project context files: always answer in one line.";
let home: string;
let workspace: string;

const answer = [
  { type: "message_start", message: { usage: { input_tokens: 10 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
].map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");

const quiet: StreamHandler = { onTextDelta: () => {}, onToolStart: () => {}, onToolResult: () => {}, onDone: () => {}, onError: () => {} };

type Body = { system: Array<{ text: string; cache_control?: unknown }>; messages: unknown[] };

function captureRequests(): Body[] {
  const sent: Body[] = [];
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    sent.push(JSON.parse(String(init?.body ?? "{}")) as Body);
    return new Response(answer, { status: 200 });
  }) as unknown as typeof fetch;
  return sent;
}

const provider = () => new NativeProvider({ type: "native", defaultWorkspace: workspace, model: "claude-haiku-4-5-20251001" });

describe("stable context in the cached system prefix", () => {
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "native-stable-home-"));
    workspace = mkdtempSync(join(tmpdir(), "native-stable-ws-"));
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(
      join(home, ".claude", ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "fake-but-fresh", refreshToken: "r", expiresAt: Date.now() + 3_600_000 } }),
    );
    process.env.HOME = home;
  });

  afterAll(() => {
    globalThis.fetch = realFetch;
    configureNativeHistorySource(() => []);
    if (REAL_HOME === undefined) delete process.env.HOME; else process.env.HOME = REAL_HOME;
    for (const d of [home, workspace]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* scratch */ } }
  });

  test("two chats send the same system prefix, marked for the cache, and none of it in the messages", async () => {
    const sent = captureRequests();
    const p = provider();
    await p.sendChat("topic:stable-a", "first chat", quiet, { stableContext: CONTEXT });
    await p.sendChat("topic:stable-b", "second chat", quiet, { stableContext: CONTEXT });
    expect(sent[0]!.system).toEqual(sent[1]!.system);
    const last = sent[1]!.system.at(-1)!;
    expect(last.text).toContain(CONTEXT);
    expect(last.cache_control).toBeDefined();
    expect(JSON.stringify(sent.map((b) => b.messages))).not.toContain(CONTEXT);
  });

  test("a send without it (/compact) keeps the prefix of the live session", async () => {
    const sent = captureRequests();
    const p = provider();
    await p.sendChat("topic:stable-kept", "hello", quiet, { stableContext: CONTEXT });
    await p.sendChat("topic:stable-kept", "/compact", quiet);
    expect(sent.at(-1)!.system).toEqual(sent[0]!.system);
  });

  test("a session rebuilt from the DB carries it in the system prompt again", async () => {
    configureNativeHistorySource(() => [
      { role: "user", content: "an earlier question" },
      { role: "assistant", content: "an earlier answer" },
      { role: "user", content: "after the restart" },
    ]);
    const sent = captureRequests();
    await provider().sendChat("topic:stable-rebuilt", "after the restart", quiet, { stableContext: CONTEXT });
    expect(JSON.stringify(sent[0]!.messages)).toContain("an earlier answer");
    expect(sent[0]!.system.at(-1)!.text).toContain(CONTEXT);
  });
});
