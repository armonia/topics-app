/**
 * Codex quota hold: lifted on the recheck tick when the usage hub reads the
 * plan with room again (13/12 wall until 19/12, week reset on 16/12 at 7%).
 *
 * @covers RESUME-04
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clearProviderHold, providerHold, setProviderHold } from "./provider-hold";
import { releaseCodexHoldIfUsageFreed } from "./codex-usage-watch";
import type { QuotaReading } from "../usage/quota-readings";

const SET_AT = Date.parse("2026-12-13T18:19:00Z");
const UNTIL = Date.parse("2026-12-19T05:01:00Z");
const NOW = Date.parse("2026-12-18T00:30:00Z");
const sec = (ms: number) => Math.floor(ms / 1000);

function hold(): void {
  setProviderHold({ untilMs: UNTIL, window: "usage_limit", reason: "Codex plan usage limit reached", provider: "codex" }, SET_AT);
}
function codex(weekPct: number, atMs: number, fiveH?: number, account = "a"): QuotaReading {
  return {
    provider: "codex", account,
    week: { pct: weekPct, t: sec(atMs), resetsAtMs: Date.parse("2026-12-23T00:00:00Z") },
    fiveH: fiveH === undefined ? null : { pct: fiveH, t: sec(atMs) },
  };
}

beforeEach(() => { clearProviderHold("codex"); });
afterEach(() => { clearProviderHold("codex"); });

describe("codex usage watch", () => {
  test("a week read at 7% after the wall was set lifts the Codex hold", () => {
    hold();
    expect(releaseCodexHoldIfUsageFreed(NOW, [codex(7, Date.parse("2026-12-16T10:00:00Z"))])).toBe(true);
    expect(providerHold(NOW, "codex")).toBeNull();
  });

  test("a reading still at 100% keeps the hold", () => {
    hold();
    expect(releaseCodexHoldIfUsageFreed(NOW, [codex(100, NOW - 60_000)])).toBe(false);
    expect(providerHold(NOW, "codex")?.untilMs).toBe(UNTIL);
  });

  test("a reading from before the wall is not evidence: the hold stays", () => {
    hold();
    expect(releaseCodexHoldIfUsageFreed(NOW, [codex(40, SET_AT - 3_600_000)])).toBe(false);
    expect(providerHold(NOW, "codex")).not.toBeNull();
  });

  test("a five-hour window read as spent keeps the hold even with the week free", () => {
    hold();
    expect(releaseCodexHoldIfUsageFreed(NOW, [codex(30, NOW - 60_000, 100)])).toBe(false);
    expect(providerHold(NOW, "codex")).not.toBeNull();
  });

  test("no usage history on this machine, or no Codex reading, leaves the hold alone", () => {
    hold();
    expect(releaseCodexHoldIfUsageFreed(NOW, null)).toBe(false);
    expect(releaseCodexHoldIfUsageFreed(NOW, [{ provider: "claude", account: "c", week: { pct: 5, t: sec(NOW) }, fiveH: null }])).toBe(false);
    expect(providerHold(NOW, "codex")).not.toBeNull();
  });

  test("the Claude hold is never touched", () => {
    setProviderHold({ untilMs: UNTIL, window: "usage_limit", reason: "Claude plan usage limit reached" }, SET_AT);
    expect(releaseCodexHoldIfUsageFreed(NOW, [codex(7, NOW - 60_000)])).toBe(false);
    expect(providerHold(NOW)).not.toBeNull();
    clearProviderHold();
  });
});
