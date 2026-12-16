/**
 * The accounts' weeks read from the quota history (moved from day-quota.test.ts).
 * @covers USAGE-29
 */
import { describe, expect, test } from "bun:test";
import type { QuotaHistorySample } from "./person-usage";
import { accountsFromHistory } from "./account-weeks";

const DAY = 86_400_000;
const NOW = Date.parse("2026-11-26T12:00:00Z");
const t = (ms: number) => Math.floor(ms / 1000);

describe("accountsFromHistory", () => {
  test("a history without reset instants infers the next reset from the last drop", () => {
    const accounts = accountsFromHistory([
      { t: t(NOW - 4 * DAY), s: { "claude|a|7d": 80 } },
      { t: t(NOW - 3 * DAY), s: { "claude|a|7d": 2 } }, // reset three days ago
      { t: t(NOW - 1000), s: { "claude|a|7d": 30 } },
    ], NOW);
    expect(accounts).toEqual([{ usedPct: 30, resetsAtMs: NOW - 3 * DAY + 7 * DAY }]);
  });

  test("an account last read 23 days ago is left out (card f24ddf98)", () => {
    const samples: QuotaHistorySample[] = [
      { t: t(NOW - 23 * DAY), s: { "claude|ghost|7d": 48 }, r: { "claude|ghost|7d": t(NOW + 3 * DAY) } },
      { t: t(NOW - 1000), s: { "claude|live|7d": 77 }, r: { "claude|live|7d": t(NOW + 5 * DAY) } },
    ];
    expect(accountsFromHistory(samples, NOW)).toEqual([{ usedPct: 77, resetsAtMs: t(NOW + 5 * DAY) * 1000 }]);
  });
});
