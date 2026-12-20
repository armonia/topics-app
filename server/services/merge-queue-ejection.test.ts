/**
 * Whose red is a merge group ejection? The jobs of run 50617962556 (20/12, group of #4837, card c31f524e)
 * are the real `gh api repos/armonia/topics-app/actions/runs/50617962556/jobs` answer, kept as a sample.
 *
 * @covers LAND-23
 */
import { describe, expect, test } from "bun:test";
import { classifyEjection } from "./merge-queue-ejection";
import type { GithubJob } from "./ci-evidence";
import sample from "./__fixtures__/merge-group-run-50617962556-jobs.json";

const jobs = sample.jobs as unknown as GithubJob[];

describe("classifyEjection", () => {
  test("the run of #4837, where shards lost the runner and gates timed out, is the infrastructure's", () => {
    const v = classifyEjection(jobs);
    expect(v.kind).toBe("environmental");
    if (v.kind === "environmental") expect(v.why).toContain("unit (2)");
  });

  test("an aggregator alone is never the card's fault", () => {
    const aggregators = jobs.filter((j) => ["unit", "check", "verdict"].includes(j.name));
    expect(aggregators.length).toBe(3);
    expect(classifyEjection(aggregators).kind).toBe("environmental");
  });

  test("a failed test in a leaf job stays the card's", () => {
    const withTest = jobs.map((j) => j.name === "unit (2)"
      ? { ...j, steps: [{ name: "Run unit tests", status: "completed", conclusion: "failure", number: 5 }] } as GithubJob
      : j);
    const v = classifyEjection(withTest);
    expect(v.kind).toBe("own");
    if (v.kind === "own") { expect(v.job.name).toBe("unit (2)"); expect(v.step).toBe("Run unit tests"); }
  });
});
