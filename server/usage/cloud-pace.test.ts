/**
 * The cloud's spending pace gate (card 5837be63).
 */
import { describe, expect, test } from "bun:test";
import { cloudPace, cloudPaceHoldReason, paceBypass } from "./cloud-pace";
import type { QuotaHistorySample } from "./person-usage";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-11-26T12:00:00Z");
const sec = (ms: number) => Math.floor(ms / 1000);

function series(account: string, from: number, to: number, resetsAtMs: number): QuotaHistorySample[] {
  const key = `claude|${account}|7d`;
  return [3, 2, 1, 0].map((h) => ({
    t: sec(NOW - h * HOUR),
    s: { [key]: from + ((to - from) * (3 - h)) / 3 },
    r: { [key]: sec(resetsAtMs) },
  }));
}

describe("cloudPace", () => {
  test("an account burning faster than what is left allows is over", () => {
    const p = cloudPace(series("a", 40, 60, NOW + 24 * HOUR), NOW);
    expect(p.over).toBe(true);
    expect(p.lead?.account).toBe("a");
    expect(p.lead?.allowedPerHour).toBe(1.7);
  });

  test("a slow burn is under pace", () => {
    expect(cloudPace(series("a", 10, 11, NOW + 24 * HOUR), NOW).over).toBe(false);
  });

  test("no history: nothing is over", () => {
    const p = cloudPace([], NOW);
    expect(p.lead).toBeNull();
    expect(p.over).toBe(false);
  });
});

describe("gate", () => {
  test("high priority bypasses, default does not", () => {
    expect(paceBypass(3)).toBe(true);
    expect(paceBypass(null)).toBe(false);
    expect(cloudPaceHoldReason(4, NOW)).toBeNull();
  });
});
