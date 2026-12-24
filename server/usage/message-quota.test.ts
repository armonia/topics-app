/**
 * One message's share of the week: the shares of an hour add up to what the
 * accounts lost in it, and there is no number where the history cannot tell.
 * @covers CHAT-USAB-05
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { messageQuotaPct, messageSpend, quotaRates, spendOf } from "./message-quota";
import { HOUR_MS } from "./person-usage";
import { callWeight } from "./project-calls";

const NOW = Date.parse("2026-12-20T12:30:00.000Z");
const SINCE = NOW - 7 * 24 * HOUR_MS;
const at = (hoursAgo: number) => new Date(NOW - hoursAgo * HOUR_MS).toISOString();
const msg = (hoursAgo: number, prompt: number, model = "claude-opus-5-5") => ({
  timestamp: at(hoursAgo), model, usagePromptTokens: prompt, usageCompletionTokens: 1_000, cacheReadTokens: prompt / 2, cacheCreationTokens: 0, cacheCreation1hTokens: 2_000,
});

/** Three chats of three engines; none of them has a transcript linked. */
const rows = [["topics", msg(3, 100_000)], ["claude-code", msg(3, 40_000)], ["codex", msg(3, 90_000, "gpt-6.2-sol")], ["claude", msg(3, 70_000)], ["topics", msg(5, 60_000)]] as const;
const db = new Database(":memory:");
db.run("CREATE TABLE topics (session_key TEXT, provider TEXT)");
db.run(`CREATE TABLE messages (session_key TEXT, role TEXT, timestamp TEXT, model TEXT, usage_prompt_tokens INTEGER, usage_completion_tokens INTEGER,
  cache_read_tokens INTEGER, cache_creation_tokens INTEGER, cache_creation_1h_tokens INTEGER)`);
rows.forEach(([provider, m], i) => {
  db.run("INSERT INTO topics VALUES (?, ?)", [`s${i}`, provider]);
  db.run("INSERT INTO messages VALUES (?, 'assistant', ?, ?, ?, ?, ?, ?, ?)", [`s${i}`, m.timestamp, m.model, m.usagePromptTokens, m.usageCompletionTokens, m.cacheReadTokens, m.cacheCreationTokens, m.cacheCreation1hTokens]);
});
const hourOf = (hoursAgo: number) => Math.floor((NOW - hoursAgo * HOUR_MS) / HOUR_MS);
/** Every hour of the window read; the holes are tested on a history file, in project-quota.test.ts. */
const ALL_WEEK = new Set(Array.from({ length: 7 * 24 + 2 }, (_, i) => hourOf(i)));
const spend = messageSpend(db, SINCE, NOW);
const rates = quotaRates(spend, new Map([[hourOf(3), 4], [hourOf(5), 1]]), { read: ALL_WEEK, jumped: new Set() }, SINCE, NOW);
const pct = (i: number) => messageQuotaPct(rows[i]![1], rates, rows[i]![0]);

describe("messageQuotaPct", () => {
  test("the hour's points go to the Claude plans' messages by weight, and add up", () => {
    expect(spend).toHaveLength(3);
    expect(pct(0)! + pct(1)!).toBeCloseTo(4, 10);
    expect(pct(0)! / pct(1)!).toBeCloseTo(spendOf(rows[0][1], "topics")!.weight / spendOf(rows[1][1], "topics")!.weight, 10);
    expect(pct(4)).toBeCloseTo(1, 10);
  });

  test("the running hour uses the last day's rate until a reading closes it", () => {
    const m = msg(0, 50_000);
    const total = spend.reduce((s, c) => s + c.weight, 0);
    expect(messageQuotaPct(m, rates, "claude-code")).toBeCloseTo((spendOf(m, "claude-code")!.weight * 5) / total, 10);
  });

  test("a total with no hour of its own uses the points per dollar of the whole window", () => {
    const usd = spend.reduce((s, c) => s + c.weight, 0) / 1_000_000;
    expect(rates.pointsPerUsd! * usd).toBeCloseTo(5, 10);
    expect(quotaRates(spend, new Map(), { read: ALL_WEEK, jumped: new Set() }, SINCE, NOW).pointsPerUsd).toBeNull();
  });

  test("no number without a history, before it, for another maker or on an API key", () => {
    expect(messageQuotaPct(rows[0][1], null, "topics")).toBeNull();
    expect(messageQuotaPct(msg(24 * 8, 50_000), rates, "topics")).toBeNull();
    expect(pct(2)).toBeNull();
    expect(pct(3)).toBeNull();
    expect(messageQuotaPct({ timestamp: at(3), model: "claude-opus-5-5" }, rates, "topics")).toBeNull();
  });

  test("a Claude model through a direct endpoint is on that endpoint's bill, not in an account's week", () => {
    expect(spendOf(rows[0][1], "direct-openrouter")).toBeNull();
    expect(messageQuotaPct(rows[0][1], rates, "direct-openrouter")).toBeNull();
  });

  test("a one-hour cache write weighs as a write, not as fresh input", () => {
    const m = { timestamp: at(3), model: "claude-opus-5-5", usagePromptTokens: 10_000, cacheReadTokens: 0, cacheCreationTokens: 0, cacheCreation1hTokens: 10_000 };
    expect(spendOf(m, "topics")!.weight).toBeCloseTo(callWeight(m.model, { input: 0, output: 0, cacheWrite: 10_000, cacheRead: 0, cacheWrite1h: 10_000 }), 6);
  });
});
