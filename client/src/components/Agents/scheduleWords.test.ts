/** @covers AGENTS-NAV-01 */
import { describe, expect, test } from "bun:test";
import { scheduleWords } from "./scheduleWords";

describe("scheduleWords", () => {
  test("a daily cron is spelled in words, with minutes only when not zero", () => {
    expect(scheduleWords({ kind: "cron", expr: "0 8 * * *" })).toEqual({ key: "agents.when.daily", params: { time: "8" } });
    expect(scheduleWords({ kind: "cron", expr: "30 18 * * *" }).params).toEqual({ time: "18:30" });
  });

  test("a weekday cron keeps the day, an interval says minutes or hours", () => {
    expect(scheduleWords({ kind: "cron", expr: "0 9 * * 1" })).toEqual({ key: "agents.when.weekly", params: { day: 1, time: "9" } });
    expect(scheduleWords({ kind: "every", minutes: 30 })).toEqual({ key: "agents.when.everyMinutes", params: { n: 30 } });
    expect(scheduleWords({ kind: "every", minutes: 60 })).toEqual({ key: "agents.when.hourly", params: {} });
    expect(scheduleWords({ kind: "every", minutes: 120 })).toEqual({ key: "agents.when.everyHours", params: { n: 2 } });
  });

  test("an exotic cron never echoes the expression", () => {
    const said = (expr: string) => { const { key, params } = scheduleWords({ kind: "cron", expr }); return [key.slice("agents.when.".length), params]; };
    expect(said("0 8 * * 1-5")).toEqual(["workdays", { time: "8" }]);
    expect(said("6 * * * *")).toEqual(["hourly", {}]);
    expect(said("*/15 * * * *")).toEqual(["everyMinutes", { n: 15 }]);
    expect(said("0 */6 * * *")).toEqual(["everyHours", { n: 6 }]);
    expect(said("*/10 8-22 * * *")).toEqual(["minutesBetween", { n: 10, from: 8, to: 22 }]);
    expect(said("30 9-18 * * *")).toEqual(["hourlyBetween", { from: 9, to: 18 }]);
    expect(said("*/20 8-12,20-22 * * *")).toEqual(["several", {}]);
    expect(said("15 9 1 * *")).toEqual(["monthly", { n: 1, time: "9:15" }]);
    expect(said("0 9 1,15 * *")).toEqual(["someDays", { time: "9" }]);
    expect(said("0 4 * * 7")).toEqual(["weekly", { day: 0, time: "4" }]);
    expect(said("@daily")).toEqual(["custom", {}]);
    expect(scheduleWords(null).key).toBe("agents.when.custom");
  });
});
