/**
 * A native chat with a project tells the model how to treat what it cannot
 * recreate and to check a result before stating it. Drives the REAL provider
 * against a stubbed API and reads the system blocks it sent.
 * @covers PROMPT-05
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { NativeProvider, nativeSystemPrompt } from "./provider";
import type { StreamHandler } from "../types";

const REAL_HOME = process.env.HOME;
const realFetch = globalThis.fetch;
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

describe("the native runtime's working rules", () => {
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "native-rules-home-"));
    workspace = mkdtempSync(join(tmpdir(), "native-rules-ws-"));
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(
      join(home, ".claude", ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "fake-but-fresh", refreshToken: "r", expiresAt: Date.now() + 3_600_000 } }),
    );
    process.env.HOME = home;
  });

  afterAll(() => {
    globalThis.fetch = realFetch;
    if (REAL_HOME === undefined) delete process.env.HOME; else process.env.HOME = REAL_HOME;
    for (const d of [home, workspace]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* scratch */ } }
  });

  test("a chat with a project sends them in the system prompt", async () => {
    const sent: string[] = [];
    globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { system?: Array<{ text: string }> };
      sent.push((body.system ?? []).map((b) => b.text).join("\n"));
      return new Response(answer, { status: 200 });
    }) as unknown as typeof fetch;
    const provider = new NativeProvider({ type: "native", defaultWorkspace: workspace, model: "claude-haiku-4-5-20251001" });
    await provider.sendChat("topic:rules-probe", "recover the database", quiet);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("work on a copy first");
    expect(sent[0]).toContain("check it before you state it");
  });

  test("no rules without files to work on", () => {
    for (const args of [{ workspace: false, globalOrchestrator: false }, { workspace: true, globalOrchestrator: true }]) {
      expect(nativeSystemPrompt({ ...args, language: "L" })).not.toContain("work on a copy first");
    }
  });
});
