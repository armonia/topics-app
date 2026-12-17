/**
 * The bar of CI placement (where a job waits, how long it runs): every change to where jobs go is judged by it.
 *
 * @covers GATE-25
 */
import { describe, expect, test } from "bun:test";
import { alarmFailures, barFailures, jobKey, rankValue, report, targetLine, type Job, type Run } from "./ci-queue-report.ts";

const M = 60_000;
const run = (id: number, conclusion: string | null, event = "pull_request"): Run => ({ id, event, branch: `b${id}`, conclusion, status: "completed", created: 0 });
const job = (r: number, created: number, started: number | null, done: number | null, runner = "gh-1", conclusion: string | null = "success", name = "unit"): Job => ({
  run: r,
  name,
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
    const tenTwelve = report([run(1, "success")], [job(1, 0, 12, 14), job(1, 14, 50, 68)], 1);
    expect(barFailures(tenTwelve).length).toBe(3);
    const drained = report([run(1, "success")], [job(1, 0, 0.2, 1), job(1, 1, 1.2, 3)], 1);
    expect(barFailures(drained)).toEqual([]);
  });

  test("the verdict gates at 15 min; 3 min is a target, printed with its gap and not gating", () => {
    // 17/12: wait p50 0.1 min, verdict p50 10.1 min. The jobs running in sequence are the whole verdict.
    const r = report([run(1, "success")], [job(1, 0, 0.1, 1.3), job(1, 1.3, 1.4, 7.5), job(1, 7.5, 7.5, 10.1)], 1);
    expect(barFailures(r)).toEqual([]);
    expect(targetLine(r)).toBe("TARGET: PR verdict p50 10.1 min, target 3 min, 7.1 min over");
    expect(barFailures(report([run(1, "success")], [job(1, 0, 0.1, 15.2)], 1))).toEqual(["PR verdict p50 15.2 min > 15"]);
    expect(targetLine(report([run(1, "success")], [job(1, 0, 0.1, 2.8)], 1))).toBe("TARGET: PR verdict p50 2.8 min, target 3 min, met");
  });

  test("the PR path says which job ends last, matrix legs and shards counted as one job", () => {
    expect(jobKey("e2e (chromium, 2/6)")).toBe("e2e");
    expect(jobKey("unit 3/8")).toBe("unit");
    expect(jobKey("verdict")).toBe("verdict");
    const r = report(
      [run(1, "success"), run(2, "success", "push")],
      [job(1, 0, 0, 1, "gh-1", "success", "changes"), job(1, 1, 2, 6, "gh-1", "success", "unit 1/2"), job(1, 1, 1, 8, "gh-1", "success", "unit 2/2"), job(1, 8, 8, 9, "gh-1", "success", "verdict"), job(2, 0, 0, 30, "gh-1", "success", "slow-push-only")],
      1,
    );
    expect(r.prPath.map((p) => p.job)).toEqual(["verdict", "unit", "changes"]);
    expect(r.prPath[1]).toEqual({ job: "unit", n: 2, endP50: 8, waitP50: 1, execP50: 7 });
  });

  test("the alarm trips when the PR verdict p50 passes 15 min", () => {
    expect(alarmFailures(report([run(1, "success")], [job(1, 0, 0, 20)], 1)).length).toBe(1);
    expect(alarmFailures(report([run(1, "success")], [job(1, 0, 0, 10)], 1))).toEqual([]);
  });
});
