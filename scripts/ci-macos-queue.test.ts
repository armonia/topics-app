/**
 * @covers GATE-35
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";

type Step = { name?: string; uses?: string; "timeout-minutes"?: number };
type Job = { "timeout-minutes"?: number; "runs-on"?: string; strategy?: unknown; steps?: Step[] };
const TEXT = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const parse = (t: string) => (Bun as unknown as { YAML: { parse(t: string): { jobs: Record<string, Job> } } }).YAML.parse(t);

// The job timeout is not what cancels a macOS leg without a runner (GitHub does, run
// 49310332852): what is kept here is the 5 min ceiling of every step.
describe("a hung macOS test fails fast", () => {
  const jobs = parse(TEXT).jobs;
  const macos = Object.entries(jobs).filter(([, j]) => /macos/.test(JSON.stringify([j["runs-on"], j.strategy])));
  it("the macOS jobs are found", () => expect(macos.map(([n]) => n)).toContain("process-groups"));
  it("process-groups: every step has its own ceiling of 5 min or less", () => {
    const steps = jobs["process-groups"].steps ?? [];
    expect(steps.length).toBeGreaterThan(0);
    for (const s of steps) expect([s.name ?? s.uses, s["timeout-minutes"]]).toEqual([s.name ?? s.uses, expect.any(Number)]);
    for (const s of steps) expect(s["timeout-minutes"]!).toBeLessThanOrEqual(5);
  });
});

// GitHub's own cancel of a macOS leg it never placed (run 49310332852, tauri, 14/12): every
// signal together, or the leg stays red.
import { forgiveStarved, eventVerdict, starvedMacosJobs, type RunJob } from "./ci-supersede.ts";

const NOTE = "The job was not acquired by Runner of type hosted even after multiple attempts";
const starvedLeg = (): RunJob => ({ id: 1, name: "tauri (macos-latest)", conclusion: "cancelled", runner_name: "", steps: [] });
const others: RunJob[] = [
  { id: 2, name: "tauri (ubuntu-latest)", conclusion: "success", runner_name: "GitHub Actions 1", steps: [{}] },
  { id: 3, name: "tauri (windows-latest)", conclusion: "success", runner_name: "GitHub Actions 2", steps: [{}] },
];
const needs = { changes: { result: "success" }, tauri: { result: "cancelled" } };
const judge = (leg: RunJob, notes = [NOTE], event = "merge_group") => {
  const jobs = [leg, ...others];
  const starved = event === "merge_group" ? starvedMacosJobs(jobs, () => notes) : [];
  return eventVerdict(forgiveStarved(needs, jobs, starved), event).state;
};

describe("a macOS leg GitHub never placed is not a red of the merge group", () => {
  it("run 49310332852: all four signals, green with the leg set aside", () => expect(judge(starvedLeg())).toBe("success"));
  it("mutation: a runner name (it started), red", () => expect(judge({ ...starvedLeg(), runner_name: "GitHub Actions 9" })).toBe("failure"));
  it("mutation: a step ran, red", () => expect(judge({ ...starvedLeg(), steps: [{}] })).toBe("failure"));
  it("mutation: failure instead of cancelled, red", () => expect(judge({ ...starvedLeg(), conclusion: "failure" })).toBe("failure"));
  it("mutation: no annotation (a human cancel), red", () => expect(judge(starvedLeg(), [])).toBe("failure"));
  it("mutation: another annotation, red", () => expect(judge(starvedLeg(), ["The operation was canceled."])).toBe("failure"));
  it("mutation: a linux leg with the same signals, red", () => expect(judge({ ...starvedLeg(), name: "tauri (ubuntu-latest)" })).toBe("failure"));
  it("mutation: on a pull request, red", () => expect(judge(starvedLeg(), [NOTE], "pull_request")).toBe("failure"));
  it("a starved macOS leg next to a real red leg of the same job: red", () => {
    const jobs = [starvedLeg(), { ...others[0], conclusion: "failure" }, others[1]];
    expect(eventVerdict(forgiveStarved({ ...needs, tauri: { result: "failure" } }, jobs, starvedMacosJobs(jobs, () => [NOTE])), "merge_group").state).toBe("failure");
  });
});

import { main } from "./ci-supersede.ts";

describe("a starved leg forgives nothing else", () => {
  it("a starved macOS leg next to a real timeout of another leg (cancelled with a runner and steps): red", () => {
    const timedOut: RunJob = { id: 4, name: "tauri (windows-latest)", conclusion: "cancelled", runner_name: "X", steps: [{}] };
    const jobs = [starvedLeg(), others[0], timedOut];
    expect(eventVerdict(forgiveStarved(needs, jobs, starvedMacosJobs(jobs, () => [NOTE])), "merge_group").state).toBe("failure");
  });
  it("main(): the run's jobs answer 403, the verdict is red (fail closed)", async () => {
    const env = { ...process.env };
    Object.assign(process.env, { GITHUB_REPOSITORY: "armonia/topics-app", GITHUB_TOKEN: "t", GITHUB_RUN_ID: "49310332852" });
    try {
      const forbidden = async () => ({ ok: false, status: 403, json: async () => ({}) });
      const code = await main(["verdict", "--needs", JSON.stringify(needs), "--event", "merge_group"], forbidden as never);
      expect(code).not.toBe(0);
    } finally {
      process.env = env;
    }
  });
});

// Run 49336027505 (merge_group, 14/12): the need came as `abandoned`, the leg (job 151818313234) had all four signals.
describe("an abandoned need is judged like a cancelled one", () => {
  const leg = (): RunJob => ({ id: 151818313234, name: "process-groups (macos-latest)", conclusion: "cancelled", runner_name: "", steps: [] });
  const abandoned = { changes: { result: "success" }, "process-groups": { result: "abandoned" } };
  const verdict = (j: RunJob, notes = [NOTE], event = "merge_group") => {
    const starved = event === "merge_group" ? starvedMacosJobs([j], () => notes) : [];
    return eventVerdict(forgiveStarved(abandoned, [j], starved), event).state;
  };
  it("run 49336027505: abandoned need, all four signals, green", () => expect(verdict(leg())).toBe("success"));
  it("mutation: a runner assigned, red", () => expect(verdict({ ...leg(), runner_name: "GitHub Actions 9" })).toBe("failure"));
  it("mutation: no annotation, red", () => expect(verdict(leg(), [])).toBe("failure"));
  it("mutation: on a pull request, red", () => expect(verdict(leg(), [NOTE], "pull_request")).toBe("failure"));
});

// Run 51471407320 (merge_group, 24/12): the runner froze inside "Setup Node", no command of ours had started.
describe("a macOS leg frozen during setup is not a red of the merge group", () => {
  const TIMEOUT = "The job has exceeded the maximum execution time of 15m0s";
  const step = (name: string, conclusion: string | null, started_at: string | null = "2026-12-24T00:19:48Z") => ({ name, conclusion, started_at });
  const frozen = (more: unknown[] = []): RunJob => ({
    ...starvedLeg(),
    runner_name: "GitHub Actions 1000339982",
    steps: [step("Set up job", "success"), step("Run actions/checkout@v5", "success"), step("Setup Bun", "success"), step("Setup Node (native bridge)", null), step("Command process tests", null, null), ...more],
  });
  it("cut at the job limit while Node was being set up: green with the leg set aside", () => expect(judge(frozen(), [TIMEOUT])).toBe("success"));
  it("mutation: a step of ours had started, red", () => expect(judge(frozen([step("Install server deps", null)]), [TIMEOUT])).toBe("failure"));
  it("mutation: a setup step failed, red", () => expect(judge(frozen([step("Setup Node (retry)", "failure")]), [TIMEOUT])).toBe("failure"));
  it("mutation: cancelled by a person, red", () => expect(judge(frozen(), ["The operation was canceled."])).toBe("failure"));
  it("mutation: on a pull request, red", () => expect(judge(frozen(), [TIMEOUT], "pull_request")).toBe("failure"));
});
