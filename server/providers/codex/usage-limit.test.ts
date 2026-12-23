/**
 * Codex names the same "usage limit spent" fact Claude's usage endpoint
 * reports numerically, but as one English sentence in the error itself. This
 * is the second writer to `server/lib/provider-hold.ts` — see AGPT-01.
 *
 * @covers AGPT-01
 */
import { describe, expect, test } from "bun:test";
import { parseCodexUsageLimit } from "./usage-limit";
import { systemTimeZone, zonedWallToMs } from "../../lib/device-time-zone";

const local = (wall: Parameters<typeof zonedWallToMs>[0]) => zonedWallToMs(wall, systemTimeZone());

const NOW = Date.parse("2026-09-11T08:00:00Z");
const MESSAGE = "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage "
  + "to purchase more credits or try again at Sep 15th, 2026 11:30 PM.";

describe("parseCodexUsageLimit", () => {
  test("reads the published reset instant out of the CLI's own sentence", () => {
    const hold = parseCodexUsageLimit(MESSAGE, NOW);
    expect(hold?.untilMs).toBe(local({ year: 2026, month: 9, day: 15, hour: 23, minute: 30 }));
    expect(hold?.reason).toBe("Codex plan usage limit reached");
  });

  test("an unrelated error never becomes a hold", () => {
    expect(parseCodexUsageLimit("connection reset by peer", NOW)).toBeNull();
    expect(parseCodexUsageLimit("", NOW)).toBeNull();
  });

  test("the marker without a readable date is not a hold: no guessed instant", () => {
    expect(parseCodexUsageLimit("You've hit your usage limit. Try again later.", NOW)).toBeNull();
    expect(parseCodexUsageLimit("You've hit your usage limit. try again at whenever we feel like it.", NOW)).toBeNull();
  });

  test("a date already in the past is not adopted as a fresh hold", () => {
    const stale = "You've hit your usage limit. try again at Jan 1st, 2020 12:00 AM.";
    expect(parseCodexUsageLimit(stale, NOW)).toBeNull();
  });

  test("the date without a time still parses", () => {
    const noTime = "You've hit your usage limit. try again at Sep 15th, 2026.";
    expect(parseCodexUsageLimit(noTime, NOW)?.untilMs).toBe(local({ year: 2026, month: 9, day: 15 }));
  });

  test("noon and midnight read the 12-hour clock correctly", () => {
    const noon = "You've hit your usage limit. try again at Sep 15th, 2026 12:00 PM.";
    const midnight = "You've hit your usage limit. try again at Sep 15th, 2026 12:00 AM.";
    expect(parseCodexUsageLimit(noon, NOW)?.untilMs).toBe(local({ year: 2026, month: 9, day: 15, hour: 12, minute: 0 }));
    expect(parseCodexUsageLimit(midnight, NOW)?.untilMs).toBe(local({ year: 2026, month: 9, day: 15, hour: 0, minute: 0 }));
  });

  test("the hour is the machine's local clock, not UTC: 6:01 AM in Rome is 05:01Z", () => {
    const before = process.env.TZ;
    process.env.TZ = "Europe/Rome";
    try {
      const msg = "You've hit your usage limit. try again at Dec 19th, 2026 6:01 AM.";
      expect(parseCodexUsageLimit(msg, Date.parse("2026-12-13T18:19:00Z"))?.untilMs).toBe(Date.parse("2026-12-19T05:01:00Z"));
    } finally {
      if (before === undefined) delete process.env.TZ; else process.env.TZ = before;
    }
  });
});
