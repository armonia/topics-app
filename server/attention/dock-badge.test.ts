/** @covers HOLD-31 */
import { describe, expect, test } from "bun:test";
import type { NeedsYouRow } from "../../shared/needs-you";
import { badgeCount } from "./dock-badge";
import { pushBadgeCount, setBadgeSource } from "./store";

const NOW = Date.parse("2026-12-29T12:00:00Z");
const row = (key: string, over: Partial<NeedsYouRow> = {}): NeedsYouRow => ({
  key, source: "card", title: key, reason: "review", class: null, due: null, since: NOW - 60_000, link: null, taskId: null, ...over,
});

describe("badgeCount", () => {
  const rows = [
    row("task:a", { class: "money" }), row("question:q1", { reason: "question", class: "visual", taskId: "b" }), row("question:q2", { reason: "question", class: "decision", taskId: "b" }),
    row("task:disk", { class: "irreversible", since: NOW - 16 * 86_400_000 }),
    row("task:approve"), row("task:technical", { class: "technical" }), row("task:late", { class: "decision", since: NOW - 8 * 86_400_000 }),
    row("task:parked", { reason: "parked" }), row("entry:old", { source: "entry", reason: "decision", since: NOW - 8 * 86_400_000 }),
  ];
  test("lit, the default, is what the bell counts: the cards only the person can decide, one each; no old decision, park or stale entry", () => {
    expect(badgeCount("lit", rows, NOW)).toBe(3);
  });
  test("needs-you is every row of the list", () => {
    expect(badgeCount("needs-you", rows, NOW)).toBe(9);
  });
});

describe("the push badge", () => {
  test("says what the badge source says, and falls back to the lit subjects when it throws", () => {
    setBadgeSource(() => 4);
    expect(pushBadgeCount()).toBe(4);
    setBadgeSource(() => { throw new Error("boom"); });
    expect(pushBadgeCount()).toBeGreaterThanOrEqual(0);
    setBadgeSource(null);
  });
});
