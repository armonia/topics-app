/**
 * A project's limit on a fixed base: 1% = 1 point of one account's week, so
 * `pct` and `points` are the same number and no day quota is read. Moved here
 * from the deleted `day-quota.test.ts`: the gate, the unit changes and the
 * agent-home exemption still hold, only the base changed.
 * @covers USAGE-29, USAGE-35
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { noteAgentHomeProject, readProjectLimitSetting, resetLimitContextForTests, resolveProjectLimit, setProjectLimit } from "./project-limit";
import { continueProject, openPauseIfNeeded, pauseState, projectPauseInfo, readProjectQuotaRow } from "../services/project-pause";
import { PROJECT_QUOTA_SCHEMA } from "../../tests/helpers/project-quota-schema";

const NOW = Date.parse("2026-11-26T12:00:00Z");

describe("pct is a fixed base (one account's week)", () => {
  const ctx = { defaults: { value: 10, unit: "pct" as const } };

  test("1 percent is 1 point with no quota to read; points and currency are taken as written", () => {
    expect(resolveProjectLimit("p", 40, { unit: "pct", ctx })).toBe(40);
    expect(resolveProjectLimit("p", 12, { unit: "points", ctx })).toBe(12);
    expect(resolveProjectLimit("p", 2500, { unit: "currency", ctx })).toBe(2500);
  });

  test("nobody chose: the default of Settings applies; None stays none; an agent home means no limit", () => {
    expect(resolveProjectLimit("p", undefined, { ctx })).toBe(10);
    expect(resolveProjectLimit("home", undefined, { ctx: { ...ctx, noDefault: new Set(["home"]) } })).toBeNull();
    expect(resolveProjectLimit("p", undefined, {})).toBeNull();
    expect(resolveProjectLimit("p", null, { unit: "pct", ctx })).toBeNull();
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
  const ctx = { defaults: { value: 10, unit: "pct" as const } };

  test("a project over its share stops and one under it does not", () => {
    setProjectLimit(db, "over", 10, "pct");
    const row = readProjectQuotaRow(db, "over");
    expect(pauseState(row, 10.5, NOW, ctx).paused).toBe(true);
    expect(pauseState(row, 9.5, NOW, ctx).paused).toBe(false);
    expect(pauseState(row, 10, NOW, ctx).paused).toBe(false); // at the line is still inside
  });

  test("pct and points compare against the same number; currency against cents", () => {
    setProjectLimit(db, "p", 20, "pct");
    expect(pauseState(readProjectQuotaRow(db, "p"), 21, NOW, ctx).paused).toBe(true);
    setProjectLimit(db, "p", 20, "points");
    expect(pauseState(readProjectQuotaRow(db, "p"), 21, NOW, ctx).paused).toBe(true);
    setProjectLimit(db, "p", 500, "currency");
    expect(pauseState(readProjectQuotaRow(db, "p"), 450, NOW, ctx).paused).toBe(false); // 500 cents
    expect(pauseState(readProjectQuotaRow(db, "p"), 550, NOW, ctx).paused).toBe(true);
  });

  test("a measure change drops the old Continua ceiling; pct and points are one measure", () => {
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

  test("a row saved in points opens the pause once and reads back as pct", () => {
    setProjectLimit(db, "p", 5, "points");
    expect(openPauseIfNeeded(db, "p", 6, NOW)).toBe(true);
    expect(openPauseIfNeeded(db, "p", 6, NOW)).toBe(false);
    expect(readProjectLimitSetting(db, "p")).toMatchObject({ unit: "pct", value: 5, chosen: true, limit: 5 });
  });

  test("Settings' default number applies to a project without a row; an old points default reads as pct", () => {
    db.run("UPDATE app_settings SET quota_default_limit = 7, quota_default_unit = 'points' WHERE id = 1");
    expect(readProjectLimitSetting(db, "new")).toMatchObject({ unit: "pct", value: 7, chosen: false, limit: 7 });
  });

  test("a project without a row pauses above the default; an explicit None never does", () => {
    expect(pauseState(null, 11, NOW, ctx).paused).toBe(true);
    expect(pauseState(null, 9, NOW, ctx).paused).toBe(false);
    expect(openPauseIfNeeded(db, "norow", 45, NOW)).toBe(true);
    setProjectLimit(db, "none", null);
    expect(openPauseIfNeeded(db, "none", 45, NOW)).toBe(false);
  });

  // Now that the default always prices (no day quota to fail open on), only the project id passed
  // through `pauseState`/`effectiveLimit` keeps an agent home with no row out of the brake.
  test("an agent home gets no default limit: no value, no limit, no pause", () => {
    noteAgentHomeProject("agent-home", "/x/.topics/agents/someone");
    expect(readProjectLimitSetting(db, "agent-home")).toMatchObject({ value: null, chosen: false, limit: null });
    expect(projectPauseInfo(db, "agent-home", 45, NOW)).toMatchObject({ limit: null, paused: false });
    expect(openPauseIfNeeded(db, "agent-home", 45, NOW)).toBe(false);
  });
});
