/** @covers SUBAGENT-37, SUBAGENT-39 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { closeDatabase, getDatabase, initDatabase } from "../db";
import { recordChildTurnUsage, spendCapVerdict } from "./native-subagent-spend";
import type { StoredMessage } from "../types";

let root = "";
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "subagent-spend-"));
  initDatabase(resolve(import.meta.dir, "../.."), root);
});
afterAll(() => { try { closeDatabase(); } catch { /* not opened */ } rmSync(root, { recursive: true, force: true }); });

const turn = (cents: number): StoredMessage => ({
  id: crypto.randomUUID(), role: "assistant", content: "x", timestamp: new Date().toISOString(),
  usagePromptTokens: 1000, usageCompletionTokens: 100, cacheReadTokens: 800, costCents: cents,
} as StoredMessage);

function addMsg(sessionKey: string, cents: number): void {
  getDatabase().query(
    "INSERT INTO messages (id, session_key, role, content, timestamp, cost_cents) VALUES (?, ?, 'assistant', 'x', ?, ?)",
  ).run(crypto.randomUUID(), sessionKey, new Date().toISOString(), cents);
}
function addChild(id: string, sessionKey: string, parent: string): void {
  getDatabase().query(
    "INSERT INTO subagents (id, parent_session_key, name, cwd, created_at, runtime, session_key, state) VALUES (?, ?, ?, '/p', ?, 'topics', ?, 'running')",
  ).run(id, parent, id, new Date().toISOString(), sessionKey);
}

describe("child turn ledger", () => {
  test("a finished turn files one usage row under the child's cwd", () => {
    expect(recordChildTurnUsage(getDatabase(), { sessionKey: "topic:ledger1", cwd: "/work/proj", model: "claude-sonnet-5-5" }, [turn(120), turn(30)])).toBe(true);
    const r = getDatabase().query("SELECT * FROM usage_records WHERE session_key = 'topic:ledger1'").all() as Array<Record<string, unknown>>;
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ project_path: "/work/proj", purpose: "subagent", input_tokens: 2000, output_tokens: 200, cache_read_tokens: 1600, measured: 1 });
    expect(r[0]!.cost_usd).toBeCloseTo(1.5);
  });
  test("a turn with no measured tokens files nothing", () => {
    expect(recordChildTurnUsage(getDatabase(), { sessionKey: "topic:ledger2", cwd: "/w", model: null }, [{ id: "a", role: "assistant", content: "", timestamp: "" } as StoredMessage])).toBe(false);
  });
});

describe("spend ceiling", () => {
  test("a child under its ceiling runs on", () => {
    addChild("c1", "topic:cap-c1", "topic:cap-chat");
    addMsg("topic:cap-c1", 100);
    expect(spendCapVerdict(getDatabase(), "topic:cap-c1", { child: 5, chain: 0 }).over).toBe(false);
  });
  test("a low ceiling stops it and the detail names the amounts", () => {
    addMsg("topic:cap-c1", 600);
    const v = spendCapVerdict(getDatabase(), "topic:cap-c1", { child: 5, chain: 0 });
    expect(v.over).toBe(true);
    expect(v.detail).toContain("$5");
  });
  test("grandchildren count toward the chain ceiling", () => {
    addChild("g1", "topic:cap-g1", "topic:cap-c1");
    addMsg("topic:cap-g1", 5000);
    const v = spendCapVerdict(getDatabase(), "topic:cap-g1", { child: 0, chain: 20 });
    expect(v.over).toBe(true);
    expect(v.detail).toContain("chain");
  });
});

describe("no double count", () => {
  test("project totals skip the child ledger rows, the messages already count", async () => {
    const { projectUsage } = await import("../usage/project-usage");
    const db = getDatabase();
    const before = projectUsage(db).totals.totalTokens;
    recordChildTurnUsage(db, { sessionKey: "topic:dup1", cwd: "/work/dup", model: "claude-sonnet-5-5" }, [turn(500)]);
    const after = projectUsage(db).totals.totalTokens;
    expect(after).toBe(before);
  });
});
