/**
 * `deviceTimeZone()`: the zone every time shown to the user is written in.
 *
 * What it must prove: it is re-read on every call (the server lives for days and
 * the runtime's own zone is cached), the user's setting beats the device, and
 * every source that is not a real zone name is skipped instead of thrown at a
 * formatter later. Three zones on purpose: the one of home, the one of the trip
 * that started this (28/11/2026, Morocco) and one with a negative offset.
 *
 * @covers APPSET-01
 */
import { describe, expect, test, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDatabase, closeDatabase } from "../db";
import { updateAppSettings } from "../services/app-settings";
import { clockHM, dayOf, deviceTimeZone, isValidTimeZone, normalizeTimeZone, systemTimeZone, zonedParts } from "./device-time-zone";

let tmpRoot: string;
let savedTz: string | undefined;

beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "device-tz-test-"));
  const migDir = join(tmpRoot, "server", "db", "migrations");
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
  if (savedTz === undefined) delete process.env.TZ;
  else process.env.TZ = savedTz;
  updateAppSettings({ timeZone: null });
});

const ZONES = ["Europe/Rome", "Africa/Casablanca", "America/New_York"] as const;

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
    process.env.TZ = "Africa/Casablanca";
    updateAppSettings({ timeZone: "Mars/Olympus_Mons" });
    expect(deviceTimeZone()).toBe("Africa/Casablanca");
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
    ["Africa/Casablanca", "19:30"],
    ["America/New_York", "14:30"],
  ] as const)("%s reads %s", (zone, clock) => {
    process.env.TZ = zone;
    expect(clockHM(AT)).toBe(clock);
    expect(zonedParts(AT).hour).toBe(Number(clock.slice(0, 2)));
  });

  test("the calendar day follows the zone too", () => {
    const lateEvening = Date.parse("2026-11-28T23:30:00Z");
    process.env.TZ = "Europe/Rome";
    expect(dayOf(lateEvening)).toBe("2026-11-29");
    process.env.TZ = "America/New_York";
    expect(dayOf(lateEvening)).toBe("2026-11-28");
  });
});
