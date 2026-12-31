// TEMPORARY: per-test step timings for the measurement run. Not part of the PR.
import { appendFileSync } from "node:fs";
import type { Reporter, TestCase, TestResult, TestStep } from "@playwright/test/reporter";

type Node = { c: string; t: string; d: number; at: number; s?: Node[] };

export default class StepsReporter implements Reporter {
  onTestEnd(test: TestCase, result: TestResult) {
    const t0 = result.startTime.getTime();
    const walk = (s: TestStep): Node => ({
      c: s.category,
      t: s.title.slice(0, 120),
      d: s.duration,
      at: s.startTime.getTime() - t0,
      ...(s.steps.length ? { s: s.steps.map(walk) } : {}),
    });
    appendFileSync(
      process.env.STEPS_FILE as string,
      JSON.stringify({
        file: test.location.file.split("tests/e2e/")[1],
        line: test.location.line,
        title: test.title,
        project: test.parent.project()?.name,
        status: result.status,
        retry: result.retry,
        duration: result.duration,
        start: t0,
        steps: result.steps.map(walk),
      }) + "\n",
    );
  }
  printsToStdio() {
    return false;
  }
}
