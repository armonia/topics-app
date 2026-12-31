/**
 * @covers KANBAN-CTX-CEILING-01
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AIProvider } from "../providers/types";
import type { AgentMessage } from "../providers/native/agent-loop";
import { compactSessionNow } from "../providers/native/provider";
import { DEFAULT_CHARS_PER_TOKEN, estimateTokens } from "../providers/native/compaction";
import { TASKS_DDL, TASKS_FK_STUBS_DDL } from "../db/test-schema";
import { contextCeilingTokens, delegationNudge, enforceContextCeiling } from "./context-ceiling";

const SESSION = "sess-1";
const TOPIC = "topic-1";

function makeDb(opts: { card: boolean; used: number }): Database {
  const db = new Database(":memory:");
  db.run(TASKS_DDL);
  db.run(TASKS_FK_STUBS_DDL);
  for (const f of ["056-compaction-markers.sql"]) db.run(readFileSync(join(import.meta.dir, "../../runtime/db/migrations", f), "utf8"));
  db.run("CREATE TABLE session_context (session_key TEXT PRIMARY KEY, used_tokens INTEGER NOT NULL, window_tokens INTEGER NOT NULL, estimated INTEGER NOT NULL DEFAULT 0, model TEXT, measured_at TEXT NOT NULL)");
  db.run("INSERT INTO session_context VALUES (?, ?, 1000000, 0, NULL, '2026-12-07')", [SESSION, opts.used]);
  if (opts.card) {
    db.run("INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, created_at, updated_at) VALUES ('t', 'p', 'x', 'in_progress', ?, '2026-12-07', '2026-12-07')", [TOPIC]);
  }
  return db;
}

function longHistory(rounds: number): AgentMessage[] {
  const msgs: AgentMessage[] = [{ role: "user", content: "Start the task." }];
  for (let i = 0; i < rounds; i++) {
    msgs.push({ role: "assistant", content: [{ type: "text", text: `round ${i}` }, { type: "tool_use", id: `t${i}`, name: "read_file", input: {} }] });
    msgs.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: "x".repeat(2_000) }] });
  }
  return msgs;
}

/** A native-like engine: `compactNow` is the real `compactSessionNow` on a real history. */
function nativeLike(history: AgentMessage[]): AIProvider & { compactCalls: number } {
  const session = { history, calibration: { charsPerToken: DEFAULT_CHARS_PER_TOKEN } as never, abort: undefined as never };
  const p = {
    name: "topics",
    compactCalls: 0,
    compactNow() { p.compactCalls++; return compactSessionNow(session); },
  };
  return p as unknown as AIProvider & { compactCalls: number };
}

describe("context ceiling for card agents", () => {
  test("a card session over the ceiling is compacted before the turn and the next turn reads under half", async () => {
    const history = longHistory(2_000);
    const before = estimateTokens(history);
    const db = makeDb({ card: true, used: before });
    const provider = nativeLike(history);
    const out = await enforceContextCeiling({ db, sessionKey: SESSION, topicId: TOPIC, provider, ceiling: 300_000 });
    expect(out.action).toBe("compacted");
    if (out.action !== "compacted") return;
    expect(out.before).toBeGreaterThan(300_000);
    expect(out.after!).toBeLessThan(out.before / 2);
    const marker = db.query("SELECT trigger, pre_tokens, post_tokens FROM compaction_markers WHERE session_key = ?").get(SESSION);
    expect(marker).toEqual({ trigger: "auto", pre_tokens: out.before, post_tokens: out.after! });
  });

  test("under the ceiling nothing happens", async () => {
    const db = makeDb({ card: true, used: 250_000 });
    const provider = nativeLike(longHistory(10));
    expect((await enforceContextCeiling({ db, sessionKey: SESSION, topicId: TOPIC, provider, ceiling: 300_000 })).action).toBe("none");
    expect(provider.compactCalls).toBe(0);
  });

  test("a person's own chat (no card) is never compacted", async () => {
    const db = makeDb({ card: false, used: 900_000 });
    const provider = nativeLike(longHistory(10));
    expect((await enforceContextCeiling({ db, sessionKey: SESSION, topicId: TOPIC, provider, ceiling: 300_000 })).action).toBe("none");
    expect(provider.compactCalls).toBe(0);
  });

  test("a CLI session gets a bare /compact turn first, and the turn waits for it", async () => {
    const db = makeDb({ card: true, used: 500_000 });
    const sent: string[] = [];
    const provider = {
      name: "claude-code",
      sendChat: async (_k: string, content: string, h: { onDone: () => void }) => { sent.push(content); setTimeout(() => h.onDone(), 5); return { runId: "r" }; },
    } as unknown as AIProvider;
    const out = await enforceContextCeiling({ db, sessionKey: SESSION, topicId: TOPIC, provider, ceiling: 300_000 });
    expect(sent).toEqual(["/compact"]);
    expect(out.action).toBe("compacted");
  });

  test("when compaction fails the turn carries the delegation nudge instead", async () => {
    const db = makeDb({ card: true, used: 500_000 });
    const provider = {
      name: "claude-code",
      sendChat: async (_k: string, _c: string, h: { onError: (e: string) => void }) => { h.onError("boom"); return { runId: "r" }; },
    } as unknown as AIProvider;
    const out = await enforceContextCeiling({ db, sessionKey: SESSION, topicId: TOPIC, provider, ceiling: 300_000 });
    expect(out).toEqual({ action: "nudge", used: 500_000 });
    expect(delegationNudge(500_000)).toContain("500k");
  });

  test("the ceiling is configurable and 0 switches it off", () => {
    expect(contextCeilingTokens({})).toBe(300_000);
    expect(contextCeilingTokens({ TOPICS_CONTEXT_CEILING_TOKENS: "150000" })).toBe(150_000);
    expect(contextCeilingTokens({ TOPICS_CONTEXT_CEILING_TOKENS: "0" })).toBe(0);
    expect(contextCeilingTokens({ TOPICS_CONTEXT_CEILING_TOKENS: "abc" })).toBe(300_000);
  });
});
