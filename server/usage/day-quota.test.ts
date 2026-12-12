/**
 * The day's quota and the limit written as a share of it (card 7195a878).
 * @covers USAGE-29, USAGE-35
 */
import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { QuotaHistorySample } from "./person-usage";
import { accountsFromHistory, dayQuotaPoints, readDayQuotaPoints, resetDayQuotaWarning } from "./day-quota";
import { noteAgentHomeProject, readProjectLimitSetting, resetLimitContextForTests, resolveProjectLimit, setProjectLimit } from "./project-limit";
import { continueProject, openPauseIfNeeded, pauseState, readProjectQuotaRow } from "../services/project-pause";
import { PROJECT_QUOTA_SCHEMA } from "../../tests/helpers/project-quota-schema";

const DAY = 86_400_000;
const NOW = Date.parse("2026-11-26T12:00:00Z");

describe("dayQuotaPoints", () => {
  test("three accounts, one exhausted: (90 - used) / days to reset, summed", () => {
    const q = dayQuotaPoints([
      { usedPct: 40, resetsAtMs: NOW + 3 * DAY },  // 50 / 3
      { usedPct: 70, resetsAtMs: NOW + 2 * DAY },  // 20 / 2
      { usedPct: 95, resetsAtMs: NOW + 1 * DAY },  // past the line: nothing
    ], NOW);
    expect(q).toBe(26.7);
  });

  test("the last hours before a reset never offer more than is left", () => {
    expect(dayQuotaPoints([{ usedPct: 10, resetsAtMs: NOW + 3_600_000 }], NOW)).toBe(80);
  });

  test("an account with no known reset is left out, and with none at all the answer is null", () => {
    expect(dayQuotaPoints([{ usedPct: 10, resetsAtMs: null }, { usedPct: 40, resetsAtMs: NOW + 5 * DAY }], NOW)).toBe(10);
    expect(dayQuotaPoints([{ usedPct: 10, resetsAtMs: null }], NOW)).toBeNull();
    expect(dayQuotaPoints([], NOW)).toBeNull();
  });

  test("a history without reset instants infers the next reset from the last drop", () => {
    const t = (ms: number) => Math.floor(ms / 1000);
    const accounts = accountsFromHistory([
      { t: t(NOW - 4 * DAY), s: { "claude|a|7d": 80 } },
      { t: t(NOW - 3 * DAY), s: { "claude|a|7d": 2 } },   // reset three days ago
      { t: t(NOW - 1000), s: { "claude|a|7d": 30 } },
    ], NOW);
    expect(accounts).toEqual([{ usedPct: 30, resetsAtMs: NOW - 3 * DAY + 7 * DAY }]);
    expect(dayQuotaPoints(accounts, NOW)).toBe(15);     // 60 / 4 days
  });
});

describe("a limit as a share of the day's quota", () => {
  const ctx = { dayQuotaPoints: 23, defaults: { value: 10, unit: "pct" as const } };

  test("pct prices against the quota; points and currency are taken as written", () => {
    expect(resolveProjectLimit("p", 40, { unit: "pct", ctx })).toBe(9.2);
    expect(resolveProjectLimit("p", 12, { unit: "points", ctx })).toBe(12);
    expect(resolveProjectLimit("p", 2500, { unit: "currency", ctx })).toBe(2500);
  });

  test("nobody chose: the default of Settings applies; None stays none; an agent home or no quota reading means no limit", () => {
    expect(resolveProjectLimit("p", undefined, { ctx })).toBe(2.3);
    expect(resolveProjectLimit("home", undefined, { ctx: { ...ctx, noDefault: new Set(["home"]) } })).toBeNull();
    expect(resolveProjectLimit("p", undefined, {})).toBeNull();
    expect(resolveProjectLimit("p", null, { unit: "pct", ctx })).toBeNull();
    expect(resolveProjectLimit("p", 40, { unit: "pct", ctx: { ...ctx, dayQuotaPoints: null } })).toBeNull();
  });
});

describe("the gate on a percentage", () => {
  let db: Database;
  beforeEach(() => {
    resetLimitContextForTests();
    db = new Database(":memory:");
    db.exec(PROJECT_QUOTA_SCHEMA);
    db.exec("CREATE TABLE app_settings (id INTEGER PRIMARY KEY, quota_default_limit REAL, quota_default_unit TEXT); INSERT INTO app_settings (id) VALUES (1)");
  });
  const ctx = { dayQuotaPoints: 50, defaults: { value: 10, unit: "pct" as const } };

  test("a project over its share stops and one under it does not", () => {
    setProjectLimit(db, "over", 20, "pct");  // 10 points
    const row = readProjectQuotaRow(db, "over");
    expect(pauseState(row, 10.5, NOW, ctx).paused).toBe(true);
    expect(pauseState(row, 9.5, NOW, ctx).paused).toBe(false);
    expect(pauseState(row, 10, NOW, ctx).paused).toBe(false);   // at the line is still inside
  });

  test("changing the unit changes what the gate compares against", () => {
    setProjectLimit(db, "p", 20, "pct");
    expect(pauseState(readProjectQuotaRow(db, "p"), 12, NOW, ctx).paused).toBe(true);   // 20% of 50 = 10
    setProjectLimit(db, "p", 20, "points");
    expect(pauseState(readProjectQuotaRow(db, "p"), 12, NOW, ctx).paused).toBe(false);  // 20 points
    setProjectLimit(db, "p", 500, "currency");
    expect(pauseState(readProjectQuotaRow(db, "p"), 450, NOW, ctx).paused).toBe(false); // 500 cents
    expect(pauseState(readProjectQuotaRow(db, "p"), 550, NOW, ctx).paused).toBe(true);
  });

  test("a measure change drops the old Continua ceiling; a change inside points does not", () => {
    setProjectLimit(db, "p", 20, "points");
    continueProject(db, "p", 25, 20);
    expect(setProjectLimit(db, "p", 30, "pct").measureChanged).toBe(false);
    expect(readProjectQuotaRow(db, "p")?.continuedUntilPct).toBe(45);
    expect(setProjectLimit(db, "p", 500, "currency").measureChanged).toBe(true);
    expect(readProjectQuotaRow(db, "p")?.continuedUntilPct).toBeNull();
  });

  test("Continua on a project in currency with no known limit buys a currency-sized step", () => {
    setProjectLimit(db, "p", 500, "currency");
    continueProject(db, "p", 600);
    expect(readProjectQuotaRow(db, "p")?.continuedUntilPct).toBe(700);
  });

  test("openPauseIfNeeded reads the stored unit once, and the setting says what was chosen", () => {
    setProjectLimit(db, "p", 5, "points");
    expect(openPauseIfNeeded(db, "p", 6, NOW)).toBe(true);
    expect(openPauseIfNeeded(db, "p", 6, NOW)).toBe(false);
    expect(readProjectLimitSetting(db, "p")).toMatchObject({ unit: "points", value: 5, chosen: true, limit: 5 });
  });

  test("Settings' default unit and number apply to a project without a row", () => {
    db.run("UPDATE app_settings SET quota_default_limit = 7, quota_default_unit = 'points' WHERE id = 1");
    expect(readProjectLimitSetting(db, "new")).toMatchObject({ unit: "points", value: 7, chosen: false, limit: 7 });
  });

  test("unconfigured project with an unknown day quota: value is the default, limit null; an agent home has no value", () => {
    db.run("UPDATE app_settings SET quota_default_limit = 10, quota_default_unit = 'pct' WHERE id = 1");
    expect(readProjectLimitSetting(db, "fresh")).toMatchObject({ value: 10, chosen: false, limit: null });
    noteAgentHomeProject("home", "/x/.topics/agents/a");
    expect(readProjectLimitSetting(db, "home")).toMatchObject({ value: null, chosen: false, limit: null });
  });

  test("a project without a row pauses above the default; an explicit None never does", () => {
    const quota50 = { dayQuotaPoints: 50, defaults: { value: 10, unit: "pct" as const } };
    expect(pauseState(null, 45, NOW, quota50).paused).toBe(true);
    expect(pauseState(null, 4, NOW, quota50).paused).toBe(false);
    db.run("UPDATE app_settings SET quota_default_limit = 10, quota_default_unit = 'points' WHERE id = 1");
    expect(openPauseIfNeeded(db, "norow", 45, NOW)).toBe(true);
    setProjectLimit(db, "none", null);
    expect(openPauseIfNeeded(db, "none", 45, NOW)).toBe(false);
  });

  test("an agent home gets no default limit", () => {
    noteAgentHomeProject("agent-home", "/x/.topics/agents/someone");
    expect(openPauseIfNeeded(db, "agent-home", 45, NOW)).toBe(false);
  });
});

describe("the unreadable-quota warning", () => {
  test("at most one per hour, by the clock it is given", () => {
    resetDayQuotaWarning();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const missing = "/nonexistent/usage-history.jsonl";
      expect(readDayQuotaPoints(NOW, missing)).toBeNull();
      expect(readDayQuotaPoints(NOW + 60_000, missing)).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(readDayQuotaPoints(NOW + 3_700_000, missing)).toBeNull();
      expect(warn).toHaveBeenCalledTimes(2);
    } finally { warn.mockRestore(); resetDayQuotaWarning(); }
  });
});

describe("stale accounts (card f24ddf98)", () => {
  const t = (ms: number) => Math.floor(ms / 1000);
  test("an account last read 23 days ago does not contribute to the day's quota", () => {
    const samples: QuotaHistorySample[] = [
      { t: t(NOW - 23 * DAY), s: { "claude|ghost|7d": 48 }, r: { "claude|ghost|7d": t(NOW + 3 * DAY) } },
      { t: t(NOW - 1000), s: { "claude|live|7d": 77 }, r: { "claude|live|7d": t(NOW + 5 * DAY) } },
    ];
    expect(accountsFromHistory(samples, NOW).map((a) => a.usedPct)).toEqual([77]);
    expect(dayQuotaPoints(accountsFromHistory(samples, NOW), NOW)).toBe(2.6);
  });
  test("with every account stale the quota is unknown (null)", () => {
    const samples: QuotaHistorySample[] = [{ t: t(NOW - 23 * DAY), s: { "claude|ghost|7d": 48 }, r: { "claude|ghost|7d": t(NOW + 3 * DAY) } }];
    expect(dayQuotaPoints(accountsFromHistory(samples, NOW), NOW)).toBeNull();
  });
});
