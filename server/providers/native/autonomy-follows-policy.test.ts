/**
 * The native engine runs a turn at the level of the policy IN FORCE, not at the
 * level stored on the chat: a leftover «yolo» under a review default works as
 * auto-apply. Drives the real provider against a stubbed API whose model asks
 * for a command only yolo lets through, and reads the tool result sent back.
 *
 * @covers PERMPOL-01, CHAT-NTOOL-08
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setGlobalPolicy } from "../../../tests/helpers/permission-policy-db";
import { closeDatabase, getDatabase, initDatabase } from "../../../scripts/lib/db/db";
import type { StreamHandler } from "../types";
import { NativeProvider } from "./provider";

const REAL_HOME = process.env.HOME;
const realFetch = globalThis.fetch;
let root = "";
let workspace = "";

const sse = (events: unknown[]) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
// Refused below yolo; where it does run, it fails on its own: the workspace is not a repository.
const COMMAND = "git branch -D no-such-branch";
const asksForCommand = sse([
  { type: "message_start", message: { usage: { input_tokens: 10 } } },
  { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "bash", input: {} } },
  { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command: COMMAND }) } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } },
]);
const says = sse([
  { type: "message_start", message: { usage: { input_tokens: 10 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
]);
const quiet: StreamHandler = { onTextDelta: () => {}, onToolStart: () => {}, onToolResult: () => {}, onDone: () => {}, onError: () => {} };

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "native-policy-")));
  workspace = join(root, "ws");
  mkdirSync(join(root, "home", ".claude"), { recursive: true });
  mkdirSync(workspace);
  writeFileSync(join(root, "home", ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "fake-but-fresh", refreshToken: "r", expiresAt: Date.now() + 3_600_000 } }));
  process.env.HOME = join(root, "home");
  initDatabase(resolve(import.meta.dir, "../../.."), join(root, "data"));
});
afterEach(() => { globalThis.fetch = realFetch; });
afterAll(() => {
  if (REAL_HOME === undefined) delete process.env.HOME; else process.env.HOME = REAL_HOME;
  try { closeDatabase(); } catch { /* not opened */ }
  try { rmSync(root, { recursive: true, force: true }); } catch { /* still held on Windows */ }
});

let seq = 0;
/** What the model is told about its command, on a chat with this stored level that follows the default. */
async function verdictFor(level: string, defaultPolicy: string): Promise<string> {
  const db = getDatabase();
  setGlobalPolicy(db, defaultPolicy);
  const sessionKey = `topic:policy-${++seq}`;
  const now = new Date().toISOString();
  db.prepare("INSERT INTO topics (id, name, slug, session_key, project_path, autonomy_level, created_at, updated_at) VALUES (?, 'T', ?, ?, ?, ?, ?, ?)").run(sessionKey, sessionKey, sessionKey, workspace, level, now, now);
  let result: string | null = null;
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    const { messages = [] } = JSON.parse(String(init?.body ?? "{}")) as { messages?: Array<{ content: unknown }> };
    const blocks = messages.flatMap((m) => (Array.isArray(m.content) ? m.content as Array<{ type: string; content?: unknown }> : []));
    const answered = blocks.find((b) => b.type === "tool_result");
    if (answered) result = JSON.stringify(answered.content);
    return new Response(answered ? says : asksForCommand, { status: 200 });
  }) as unknown as typeof fetch;
  const provider = new NativeProvider({ type: "native", defaultWorkspace: workspace, model: "claude-haiku-4-5-20251001" });
  await provider.sendChat(sessionKey, "drop the branch", quiet);
  provider.stop?.();
  if (result === null) throw new Error("the engine never answered the tool call");
  return result;
}

describe("the engine's level is the policy in force", () => {
  test("a leftover yolo level under a review default works as auto-apply: the destructive command is refused", async () => {
    expect(await verdictFor("yolo", "review")).toContain("Comando bloccato");
  });

  test("the same command runs when the policy in force really is yolo", async () => {
    expect(await verdictFor("auto-apply", "yolo")).not.toContain("Comando bloccato");
  });
});
