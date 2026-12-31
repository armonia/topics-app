/**
 * `deviceTimeZone()`: the zone every time shown to the user is written in.
 *
 * What it must prove: it is re-read on every call (the server lives for days and
 * the runtime's own zone is cached), the user's setting beats the device, and
 * every source that is not a real zone name is skipped instead of thrown at a
 * formatter later. Three zones on purpose, all with stable rules because CI runs
 * on Linux with another ICU table: Rome (customers), New York (negative offset,
 * its own DST dates) and Kolkata (+05:30, a half hour). A wall clock is checked
 * against the operating system (`date`), never against the library the code uses:
 * on 28/11/2026 Node's ICU said Casablanca was +01 while the system said +00.
 *
 * @covers APPSET-01
 */
import { describe, expect, test, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDatabase, closeDatabase } from "../../scripts/lib/db/db";
import { updateAppSettings } from "../services/app-settings";
import { restoreTimeZone, systemClock, systemDay } from "../../tests/helpers/system-clock";
import {
  clockHM, dayOf, deviceTimeZone, isValidTimeZone, nextWallClockAfter, normalizeTimeZone, startOfDayMs, systemTimeZone, zonedParts, zonedWallToMs,
} from "./device-time-zone";

let tmpRoot: string;
let savedTz: string | undefined;

beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "device-tz-test-"));
  const migDir = join(tmpRoot, "runtime", "db", "migrations");
  mkdirSync(migDir, { recursive: true });
  const realMigDir = join(import.meta.dir, "..", "db", "migrations");
  for (const f of readdirSync(realMigDir)) {
    if (f.endsWith(".sql")) writeFileSync(join(migDir, f), readFileSync(join(realMigDir, f), "utf-8"));
  }
  initDatabase(tmpRoot);
});

afterAll(() => {
  try { closeDatabase(); } catch { /* best-effort: already closed */ }
  rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  savedTz = process.env.TZ;
  updateAppSettings({ timeZone: null });
});

afterEach(() => {
  restoreTimeZone(savedTz);
  updateAppSettings({ timeZone: null });
});

const ZONES = ["Europe/Rome", "America/New_York", "Asia/Kolkata"] as const;

describe("deviceTimeZone", () => {
  for (const zone of ZONES) {
    test(`follows $TZ = ${zone}, and follows it again when it changes in the same process`, () => {
      process.env.TZ = zone;
      expect(deviceTimeZone()).toBe(zone);
      process.env.TZ = "Asia/Tokyo";
      expect(deviceTimeZone()).toBe("Asia/Tokyo");
      process.env.TZ = zone;
      expect(deviceTimeZone()).toBe(zone);
    });
  }

  test("the user's setting wins over $TZ", () => {
    process.env.TZ = "Europe/Rome";
    updateAppSettings({ timeZone: "America/New_York" });
    expect(deviceTimeZone()).toBe("America/New_York");
    updateAppSettings({ timeZone: null });
    expect(deviceTimeZone()).toBe("Europe/Rome");
  });

  test("a stored name the runtime does not know is skipped, not used", () => {
    process.env.TZ = "Asia/Kolkata";
    updateAppSettings({ timeZone: "Mars/Olympus_Mons" });
    expect(deviceTimeZone()).toBe("Asia/Kolkata");
  });

  test("a $TZ that is not a zone falls through to the system link or the runtime, never to a fixed zone", () => {
    process.env.TZ = "not a zone";
    const got = deviceTimeZone();
    expect(isValidTimeZone(got)).toBe(true);
    expect(got).toBe(systemTimeZone());
  });

  test("a POSIX leading colon in $TZ is accepted", () => {
    process.env.TZ = ":America/New_York";
    expect(deviceTimeZone()).toBe("America/New_York");
  });
});

describe("normalizeTimeZone", () => {
  test("gives the canonical spelling of a valid name and null for anything else", () => {
    expect(normalizeTimeZone("europe/rome")).toBe("Europe/Rome");
    expect(normalizeTimeZone(" America/New_York ")).toBe("America/New_York");
    expect(normalizeTimeZone("Nowhere/Land")).toBeNull();
    expect(normalizeTimeZone("")).toBeNull();
  });
});

describe("the wall clock in the three zones", () => {
  // 2026-11-28 19:30 UTC: the evening the promise was made an hour wrong.
  const AT = Date.parse("2026-11-28T19:30:00Z");

  test.each([
    ["Europe/Rome", "20:30"],
    ["America/New_York", "14:30"],
    ["Asia/Kolkata", "01:00"],
  ] as const)("%s reads what the system reads (%s)", (zone, clock) => {
    process.env.TZ = zone;
    // The expected value is the operating system's, not the library's own.
    expect(clockHM(AT)).toBe(systemClock(zone, AT));
    expect(systemClock(zone, AT)).toBe(clock);
    expect(zonedParts(AT).hour).toBe(Number(clock.slice(0, 2)));
  });

  test.each([...ZONES])("%s: the calendar day is the system's too", (zone) => {
    const lateEvening = Date.parse("2026-11-28T23:30:00Z");
    process.env.TZ = zone;
    expect(dayOf(lateEvening)).toBe(systemDay(zone, lateEvening));
  });

  test("the calendar day follows the zone: late in Rome is still yesterday in New York", () => {
    const lateEvening = Date.parse("2026-11-28T23:30:00Z");
    process.env.TZ = "Europe/Rome";
    expect(dayOf(lateEvening)).toBe("2026-11-29");
    process.env.TZ = "America/New_York";
    expect(dayOf(lateEvening)).toBe("2026-11-28");
  });
});

describe("wall clock to instant", () => {
  const DAY = 86_400_000;

  test.each([...ZONES])("%s: the instant found reads the asked wall clock on the system", (zone) => {
    process.env.TZ = zone;
    for (const [year, month, day] of [[2026, 1, 15], [2026, 7, 15], [2026, 11, 28]] as const) {
      const ms = zonedWallToMs({ year, month, day, hour: 9, minute: 30 });
      expect(systemClock(zone, ms)).toBe("09:30");
      expect(systemDay(zone, ms)).toBe(`${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`);
    }
  });

  test("across the clocks going back, the first of the two passes wins; across a gap, it is pushed ahead", () => {
    process.env.TZ = "Europe/Rome";
    // 2026-10-25: 02:30 happens twice (00:30Z and 01:30Z).
    expect(zonedWallToMs({ year: 2026, month: 10, day: 25, hour: 2, minute: 30 })).toBe(Date.parse("2026-10-25T00:30:00Z"));
    // 2026-03-29: 02:30 does not exist; the clock jumps from 02:00 to 03:00.
    expect(systemClock("Europe/Rome", zonedWallToMs({ year: 2026, month: 3, day: 29, hour: 2, minute: 30 }))).toBe("03:30");
  });

  test.each([...ZONES])("%s: a day is the user's day, not a block of 24 hours", (zone) => {
    process.env.TZ = zone;
    // A moment after the clocks went back in New York (2026-11-01): the day lasted 25 hours.
    const noon = Date.parse("2026-11-01T17:00:00Z");
    const start = startOfDayMs(noon);
    expect(systemClock(zone, start)).toBe("00:00");
    expect(systemDay(zone, start)).toBe(systemDay(zone, noon));
    const before = startOfDayMs(noon, 1);
    expect(systemClock(zone, before)).toBe("00:00");
    expect(start - before).toBeGreaterThanOrEqual(23 * 3_600_000);
    expect(start - before).toBeLessThanOrEqual(DAY + 3_600_000);
  });

  test.each([...ZONES])("%s: «until 10:00» is the first 10:00 on the user's wall clock after the start", (zone) => {
    process.env.TZ = zone;
    const start = Date.parse("2026-11-28T23:30:00Z");
    const ends = nextWallClockAfter(start, 10 * 60);
    expect(systemClock(zone, ends)).toBe("10:00");
    expect(ends).toBeGreaterThan(start);
    expect(ends - start).toBeLessThanOrEqual(DAY + 3_600_000);
    // Started exactly at the end time: the next one is a day later, not now.
    expect(nextWallClockAfter(ends, 10 * 60)).toBeGreaterThan(ends);
  });
});
