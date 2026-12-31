/**
 * A LONG COMMAND READS THE SAME WHEREVER IT IS SHOWN (CHAT-DOING-01).
 *
 * The server sends the head of a command and the client reads it into words, so
 * the length of that head decides what the person is told. Each case takes the
 * road of the real payload, server function first and client sentence after: the
 * history of a chat, and the strip of the work under it. The card's road is in
 * `server/services/task-dispatcher.test.ts`, on the same command.
 *
 * @covers CHAT-DOING-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { rowSentence, resolveToolDetail } from "../../client/src/components/Chat/toolDetail";
import { sayCall, sayToolLine } from "../../client/src/lib/doing";
import { t } from "../../client/src/lib/i18n";
import { loadToolWords } from "../../client/src/lib/toolWords";
import type { ToolCall as ClientToolCall } from "../../client/src/types";
import { getDatabase } from "../../scripts/lib/db/db";
import { insertSubagent } from "../../server/lib/subagent-store";
import { liveWorkOf } from "../../server/routes/live-work";
import { COMMAND_PREVIEW_CHARS } from "../../shared/command-preview";
import { leanToolCallForHistory, WIRE_STRING_PREVIEW_CHARS } from "../../shared/lean-tool-call";
import type { ToolCall } from "../../shared/types";
import { LONG_COMMAND, LONG_COMMAND_SAYS } from "../helpers/long-command";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "./helpers";

const ROOT = testTmpDir("command-preview");
beforeAll(async () => { setupTestDataDir(join(ROOT, "data")); await loadToolWords(); });
afterAll(() => cleanupTestDataDir(ROOT));

const it = (key: string, vars?: Record<string, string>) => t(key, "it", vars);
const shell = (command: string): ToolCall => ({
  id: "a", name: "Bash", status: "success", args: { command }, detail: { type: "shell", command, output: "ok" }, result: "ok",
});
const ofHistory = (tc: ToolCall) => leanToolCallForHistory(tc) as ClientToolCall;
const rowOf = (tc: ClientToolCall) => rowSentence(it, tc, resolveToolDetail(tc))?.text;

describe("a command whose piece that counts is past the first 1,024 characters", () => {
  test("the fixture tells the thresholds apart", () => {
    expect(LONG_COMMAND.length).toBe(1_900);
    expect(sayCall(it, "Bash", { command: LONG_COMMAND })).toBe(LONG_COMMAND_SAYS);
    for (const cut of [512, 1_024]) expect(sayCall(it, "Bash", { command: LONG_COMMAND.slice(0, cut) })).not.toBe(LONG_COMMAND_SAYS);
  });

  test("in the history of a chat", () => {
    expect(rowOf(ofHistory(shell(LONG_COMMAND)))).toBe(LONG_COMMAND_SAYS);
  });

  test("in the strip under the chat that launched the agent", async () => {
    const ctx = await createTestAppContext();
    const child = "11111111-1111-4111-8111-111111111111";
    insertSubagent(getDatabase(), {
      id: child, parentSessionKey: "topic:parent", name: "Colonna", model: null, agentType: null, effort: null, promptSnippet: null,
      cwd: ROOT, branch: null, claudeSessionId: null, createdAt: new Date().toISOString(), runtime: "topics", sessionKey: "topic:child",
    });
    ctx.saveLocalMessages("topic:child", [
      { id: "u", role: "user", content: "vai", timestamp: new Date(Date.now() - 2_000).toISOString(), parentId: null },
      { id: "m", role: "assistant", content: "", timestamp: new Date().toISOString(), parentId: "u", partial: true,
        blocks: [{ kind: "tool", toolCall: { ...shell(LONG_COMMAND), status: "running" } }], toolCalls: [{ ...shell(LONG_COMMAND), status: "running" }] },
    ]);
    const row = liveWorkOf(ctx, { id: "parent", sessionKey: "topic:parent" }).rows.find((r) => r.id === child);
    expect(sayToolLine(it, (row as { preview: string }).preview)).toBe(LONG_COMMAND_SAYS);
  });
});

describe("only the command of a shell keeps more of its head", () => {
  const long = "x".repeat(5_000);

  test("the command stops at the threshold, and the counter says what is missing", () => {
    const lean = leanToolCallForHistory(shell(long));
    expect((lean.detail as { command: string }).command.length).toBe(COMMAND_PREVIEW_CHARS);
    expect(lean.detailBytes).toBe(5_000 - COMMAND_PREVIEW_CHARS + "ok".length);
    expect("reading" in lean).toBe(false);
  });

  test("every other text of it, and the command of another tool, stay at the shorter one", () => {
    const cwd = leanToolCallForHistory({ ...shell("ls"), detail: { type: "shell", command: "ls", cwd: long } });
    expect((cwd.detail as { cwd: string }).cwd.length).toBe(WIRE_STRING_PREVIEW_CHARS);
    const monitor = leanToolCallForHistory({ ...shell("ls"), name: "Monitor", detail: { type: "monitor", command: long } as ToolCall["detail"] });
    expect((monitor.detail as { command: string }).command.length).toBe(WIRE_STRING_PREVIEW_CHARS);
  });
});

test("a tool nobody knows never prints the whole command it carries", () => {
  expect(sayToolLine(it, `esegui_remoto: ${LONG_COMMAND}`).length).toBeLessThanOrEqual(200);
});
