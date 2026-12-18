/**
 * The bar of CI placement (where a job waits, how long it runs): every change to where jobs go is judged by it.
 *
 * @covers GATE-25
 */
import { describe, expect, test } from "bun:test";
import { alarmFailures, barFailures, criticalPath, rankValue, report, type Job, type Run } from "./ci-queue-report.ts";

const M = 60_000;
const run = (id: number, conclusion: string | null, event = "pull_request"): Run => ({ id, event, branch: `b${id}`, conclusion, status: "completed", created: 0 });
const job = (r: number, created: number, started: number | null, done: number | null, runner = "gh-1", conclusion: string | null = "success"): Job => ({
  run: r,
  name: "unit",
  conclusion,
  created: created * M,
  started: started === null ? null : started * M,
  done: done === null ? null : done * M,
  runner,
});

describe("ci-queue-report", () => {
  test("rankValue reads the sorted value at the rank", () => {
    expect(rankValue([5, 1, 3], 0.5)).toBe(3);
    expect(Number.isNaN(rankValue([], 0.5))).toBe(true);
  });

  test("wait is created to started, run is started to done, the verdict is the last job of the run", () => {
    const r = report([run(1, "success")], [job(1, 0, 10, 12), job(1, 12, 20, 25)], 1);
    expect(r.waitP50).toBe(10);
    expect(r.execP50).toBe(5);
    expect(r.prVerdictP50).toBe(25);
    expect(r.busyAvg).toBe(Math.round((7 / 60) * 10) / 10);
  });

  test("a job cancelled before any runner took it is queue, never execution", () => {
    // GitHub sets started_at at creation for these: 30 minutes of "duration" that were only waiting.
    const r = report([run(1, "cancelled")], [job(1, 0, 0, 30, "", "cancelled"), job(1, 0, 1, 3)], 1);
    expect(r.jobsRun).toBe(1);
    expect(r.execP50).toBe(2);
    expect(r.queuedNeverStarted).toBe(1);
  });

  test("cancelled runs and pushes to main give no PR verdict, red PR runs are counted", () => {
    const r = report([run(1, "failure"), run(2, "cancelled"), run(3, "success", "push")], [job(1, 0, 1, 2), job(2, 0, 1, 2), job(3, 0, 1, 2)], 1);
    expect(r.prRunsDone).toBe(1);
    expect(r.prRunsRed).toBe(1);
  });

  test("the bar fails on the numbers of 10/12 and passes on a drained queue", () => {
    const today = report([run(1, "success")], [job(1, 0, 12, 14), job(1, 14, 50, 68)], 1);
    expect(barFailures(today).length).toBe(3);
    const drained = report([run(1, "success")], [job(1, 0, 0.5, 3), job(1, 3, 3.5, 11)], 1);
    expect(barFailures(drained)).toEqual([]);
  });

  test("the alarm trips when the PR verdict p50 passes 15 min", () => {
    expect(alarmFailures(report([run(1, "success")], [job(1, 0, 0, 20)], 1)).length).toBe(1);
    expect(alarmFailures(report([run(1, "success")], [job(1, 0, 0, 10)], 1))).toEqual([]);
  });
});

describe("criticalPath", () => {
  test("names the job that finished last, folds shards, ignores the verdict aggregator", () => {
    const j = (name: string, start: number, done: number): Job => ({ ...job(1, 0, start, done), name });
    const rows = criticalPath([run(1, "success")], [j("e2e (2)", 4, 9), j("gates", 6, 7), j("verdict", 9, 9.5)]);
    expect(rows).toEqual([{ name: "e2e", last: 1, waitP50: 4, execP50: 5 }]);
  });
});
