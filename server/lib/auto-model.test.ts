/**
 * The rule that moves an Automatic chat up: thresholds, what counts as the turn
 * before, and that it never comes back down.
 *
 * @covers MSEL-15
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { AUTO_MODEL_DEFAULTS, automaticModel, forgetAutomaticModel, outgrows, parseAutoModelThresholds, previousTurnFacts, recordPromptSize } from "./auto-model";

function seed(): Database {
  const db = new Database(":memory:");
  db.run("CREATE TABLE topics (id TEXT PRIMARY KEY, session_key TEXT, auto_model TEXT, last_prompt_tokens INTEGER)");
  db.run("CREATE TABLE messages (session_key TEXT, role TEXT, blocks TEXT, tool_calls TEXT, partial INTEGER, sort_order INTEGER)");
  db.run("INSERT INTO topics (id, session_key) VALUES ('t', 's')");
  return db;
}

let order = 0;
function row(db: Database, role: "user" | "assistant", tools: string[] = [], partial = 0): void {
  const blocks = tools.map((name) => ({ kind: "tool", toolCall: { name } }));
  db.run("INSERT INTO messages VALUES ('s', ?, ?, '[]', ?, ?)", [role, JSON.stringify(blocks), partial, ++order]);
}

const newest = (family: string) => `newest-${family}`;
const pick = (db: Database, mayClimb = true) => automaticModel(db, { topicId: "t", sessionKey: "s" }, { mayClimb, newest, thresholds: AUTO_MODEL_DEFAULTS });
const times = (n: number, name = "bash") => Array.from({ length: n }, () => name);

describe("the thresholds", () => {
  const under = { subAgents: 0, toolCalls: 14, contextTokens: 60_000 };
  test("start at one sub-agent, 15 tool calls, more than 60000 tokens", () => {
    expect(outgrows(under, AUTO_MODEL_DEFAULTS)).toBe(false);
    expect(outgrows({ ...under, subAgents: 1 }, AUTO_MODEL_DEFAULTS)).toBe(true);
    expect(outgrows({ ...under, toolCalls: 15 }, AUTO_MODEL_DEFAULTS)).toBe(true);
    expect(outgrows({ ...under, contextTokens: 60_001 }, AUTO_MODEL_DEFAULTS)).toBe(true);
  });
  test("come from the autoModel key, each on its own", () => {
    expect(parseAutoModelThresholds({ autoModel: { toolCalls: 3.9, contextTokens: -1, subAgents: "2" } })).toEqual({ subAgents: 1, toolCalls: 3, contextTokens: 60_000 });
    expect(parseAutoModelThresholds(null)).toEqual(AUTO_MODEL_DEFAULTS);
  });
});

describe("the turn before", () => {
  test("is the answers of the last exchange, not older ones nor the one being written", () => {
    const db = seed();
    row(db, "user");
    row(db, "assistant", times(20));
    row(db, "user");
    row(db, "assistant", ["bash", "mcp__topics__spawn_agent"]);
    row(db, "assistant", ["bash"]);
    row(db, "user");
    row(db, "assistant", times(30), 1);
    expect(previousTurnFacts(db, "s")).toEqual({ subAgents: 1, toolCalls: 3, contextTokens: 0 });
  });
});

describe("the model of an Automatic turn", () => {
  test("is the everyday one until the work grows, then the capable one for good", () => {
    const db = seed();
    expect(pick(db)).toEqual({ model: "newest-sonnet", climbed: false });
    recordPromptSize(db, "t", 70_000);
    expect(pick(db, false)).toEqual({ model: "newest-sonnet", climbed: false });
    expect(pick(db)).toEqual({ model: "newest-opus", climbed: true });
    recordPromptSize(db, "t", 10);
    expect(pick(db)).toEqual({ model: "newest-opus", climbed: false });
  });
  test("starts over only when a default chosen by hand replaced it", () => {
    const db = seed();
    recordPromptSize(db, "t", 70_000);
    pick(db);
    forgetAutomaticModel(db, "t");
    expect(pick(db, false).model).toBe("newest-sonnet");
  });
});
