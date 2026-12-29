/**
 * A lean resume on a CLI whose session is gone gets the whole context again.
 * @covers CTX-STABLE-02
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { groundLeanTurn } from "./chat-context";
import type { ChatTurnScope } from "./chat-turn-scope";

function leanTurn(provider: string, rows: string[]) {
  const db = new Database(":memory:");
  db.run("CREATE TABLE claude_code_sessions (session_key TEXT PRIMARY KEY, claude_session_id TEXT)");
  db.run("CREATE TABLE codex_sessions (session_key TEXT PRIMARY KEY, codex_thread_id TEXT)");
  for (const row of rows) db.run(row);
  return {
    envelope: { lean: true }, topicProvider: { name: provider }, ctx: { db }, sessionKey: "k",
    matchedTopic: null, body: {}, carried: [], messages: [], lastUserMsg: null, turnUserContent: "carry on", planMode: false,
  } as unknown as ChatTurnScope;
}

describe("groundLeanTurn on a CLI engine", () => {
  test.each(["claude-code", "codex"])("%s with no stored session is assembled whole", (provider) => {
    const turn = leanTurn(provider, []);
    groundLeanTurn(turn);
    expect(turn.envelope.lean).toBeFalsy();
  });

  test.each([
    ["claude-code", "INSERT INTO claude_code_sessions VALUES ('k', 's1')"],
    ["codex", "INSERT INTO codex_sessions VALUES ('k', 't1')"],
  ])("%s that still has its session stays lean", (provider, row) => {
    const turn = leanTurn(provider, [row]);
    groundLeanTurn(turn);
    expect(turn.envelope.lean).toBe(true);
  });
});
