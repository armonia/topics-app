/**
 * @covers KANBAN-WORK-CLOCK-01
 */
import { describe, expect, test } from "bun:test";
import { estimateBasis, type EstimateBasis } from "./task-countdown";
import { estimatePlan, summarizeRunning, workMeasure, type EstimatePlan } from "./work-measure";

const MIN = 60_000;
const T0 = Date.parse("2026-12-23T10:00:00.000Z");
const at = (minutes: number) => new Date(T0 + minutes * MIN).toISOString();
const basisOf = (minutes: number[]) => estimateBasis(minutes.map((m) => ({ agentMs: m * MIN }))) as EstimateBasis;
const plan: EstimatePlan = { firstMs: 40 * MIN, reviseAtMs: 30 * MIN, revisedMs: 65 * MIN };

describe("estimatePlan", () => {
  test("the figure moves at three quarters, to what the cards that got there took", () => {
    // 0.7 of the fifteen: 42 minutes. Past 31.5: 45, 60, 90, 120, 240, whose 0.8 is 144.
    const p = estimatePlan(basisOf([5, 8, 10, 12, 14, 16, 18, 20, 22, 30, 45, 60, 90, 120, 240]));
    expect(p).toEqual({ firstMs: 42 * MIN, reviseAtMs: 31.5 * MIN, revisedMs: 144 * MIN });
  });
  test("a history that never ran past the figure gives no reason to move it", () => {
    expect(estimatePlan(basisOf([20, 20, 20, 20, 20]))).toEqual({ firstMs: 20 * MIN, reviseAtMs: null, revisedMs: null });
  });
});

describe("workMeasure", () => {
  const running = (booked: number, sinceMin: number) => ({ bookedMs: booked * MIN, since: at(sinceMin), plan });
  test("booked plus the open stretch: right while the turn is still open", () => {
    expect(workMeasure(running(0, 0), T0 + 12 * MIN)).toEqual({
      workedMs: 12 * MIN,
      estimate: { firstMs: 40 * MIN, currentMs: 40 * MIN, revised: false, leftMs: 28 * MIN, overMs: 0 },
    });
    expect(workMeasure(running(10, 0), T0 + 12 * MIN).workedMs).toBe(22 * MIN);
  });
  test("a stopped clock stands still, whatever the time is", () => {
    const held = { bookedMs: 18 * MIN, since: null, plan };
    expect(workMeasure(held, T0 + 500 * MIN)).toEqual(workMeasure(held, T0));
  });
  test("one revision, and the first figure stays in view", () => {
    expect(workMeasure(running(0, 0), T0 + 30 * MIN).estimate)
      .toEqual({ firstMs: 40 * MIN, currentMs: 65 * MIN, revised: true, leftMs: 35 * MIN, overMs: 0 });
  });
  test("past the revised figure the work runs OVER, and never moves the figure again", () => {
    for (const m of [66, 83, 400]) {
      expect(workMeasure(running(0, 0), T0 + m * MIN).estimate)
        .toEqual({ firstMs: 40 * MIN, currentMs: 65 * MIN, revised: true, leftMs: 0, overMs: (m - 65) * MIN });
    }
  });
  test("no estimate, no figure: only the time worked", () => {
    expect(workMeasure({ bookedMs: 5 * MIN, plan: null }, T0)).toEqual({ workedMs: 5 * MIN, estimate: null });
  });
});

test("summarizeRunning: the soonest among those within their estimate, and how many are past it", () => {
  const card = (minutes: number, estimate?: EstimatePlan) => ({ agentMs: minutes * MIN, ...(estimate ? { estimate } : {}) });
  expect(summarizeRunning([card(10, plan), card(25, plan), card(83, plan), card(5)], T0)).toEqual({ count: 4, nearestLeftMs: 15 * MIN, over: 1 });
  expect(summarizeRunning([card(5)], T0)).toEqual({ count: 1, nearestLeftMs: null, over: 0 });
});
