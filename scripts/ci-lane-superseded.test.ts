/**
 * @covers GATE-41, GATE-42, GATE-43
 *
 * The wiring of the two cures of 17/12/2026 (card ba91c2b0), on top of the bars of their
 * scripts (scripts/e2e-lane.test.sh, scripts/ci-cancel-superseded.test.sh, both run here):
 *  - the shards read the map of `e2e lane check`, which can only delay them, never strand them;
 *  - prepare-e2e gets the same look at the end of `e2e placement` (scripts/prep-lane.test.sh, run here);
 *  - ci-cancel-superseded.yml runs on every new merge group, every closed PR and on a schedule.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";

type Step = { id?: string; name?: string; if?: string; run?: string; env?: Record<string, string>; "continue-on-error"?: unknown; "timeout-minutes"?: number; with?: Record<string, string> };
type Job = { steps?: Step[]; needs?: string | string[]; if?: string; "runs-on"?: string; "continue-on-error"?: unknown; "timeout-minutes"?: number; outputs?: Record<string, string> };
type Doc = { on: Record<string, unknown>; jobs: Record<string, Job>; concurrency?: { group?: string; "cancel-in-progress"?: unknown } };
const parse = (p: string) => (Bun as unknown as { YAML: { parse(t: string): Doc } }).YAML.parse(readFileSync(new URL(p, import.meta.url), "utf8"));
const ci = parse("../.github/workflows/ci.yml");
const sweeper = parse("../.github/workflows/ci-cancel-superseded.yml");
const closer = parse("../.github/workflows/ci-pr-closed.yml");
const runnerWorkflow = parse("../.github/workflows/hcloud-runner.yml");
const bar = (script: string) => {
  const r = Bun.spawnSync(["bash", new URL(script, import.meta.url).pathname], { stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
};

describe("GATE-41: the shards leave a lane the governor keeps paused", () => {
  const lane = ci.jobs["e2e-lane"]!;
  const e2e = ci.jobs.e2e!;
  it("the bar of scripts/e2e-lane.sh holds", () => {
    const r = bar("./e2e-lane.test.sh");
    expect(r.out).not.toContain("FAIL");
    expect(r.code).toBe(0);
  }, 60_000);
  it("e2e waits for the check and reads its map first, the map of e2e placement when it is empty", () => {
    expect([e2e.needs ?? []].flat()).toContain("e2e-lane");
    expect(e2e["runs-on"]).toContain("needs.e2e-lane.outputs.placement || needs.hcloud.outputs.placement || '{}'");
    // The attempt guard stays: a re-run shard never goes back to a booking already given back.
    expect(e2e["runs-on"]).toContain("needs.hcloud.outputs.attempt == format('{0}', github.run_attempt)");
  });
  it("the check can delay the shards, never strand them or turn the run red", () => {
    expect(lane["continue-on-error"]).toBe(true);
    expect(lane["timeout-minutes"]).toBeLessThanOrEqual(30);
    // A skipped check must not skip the shards: their `if` carries a status function.
    expect(e2e.if).toContain("!cancelled()");
    // Whenever client-bundle can run (it takes its place in the shards' needs), booked or not.
    expect(lane.if).toBe(ci.jobs["client-bundle"]!.if!.replace(/\s+/g, " "));
  });
  it("the shards do not wait for client-bundle: a bundle queued on a paused lane must not hold them", () => {
    expect([e2e.needs ?? []].flat()).not.toContain("client-bundle");
    expect([lane.needs ?? []].flat()).toEqual(expect.arrayContaining(["changes", "hcloud"]));
    // No step of the shards reads the result of a job they do not need.
    expect(JSON.stringify(e2e)).not.toContain("needs.client-bundle");
  });
  it("the check sees the admin token only on a hosted runner, like e2e placement", () => {
    expect(lane["runs-on"]).toBe("ubuntu-latest");
  });
  it("it starts with prepare-e2e, not after it (its own queue overlaps the prep)", () => {
    expect([lane.needs ?? []].flat()).not.toContain("prepare-e2e");
  });
});

describe("GATE-41: prepare-e2e leaves a lane the governor keeps paused", () => {
  const create = runnerWorkflow.jobs.create!;
  const steps = create.steps ?? [];
  const prep = steps.find((s) => s.id === "prep")!;
  it("the bar of scripts/prep-lane.sh holds", () => {
    const r = bar("./prep-lane.test.sh");
    expect(r.out).not.toContain("FAIL");
    expect(r.code).toBe(0);
  });
  it("the check is the last step of e2e placement, right before prepare-e2e exists", () => {
    expect(steps.at(-1)?.id).toBe("prep");
    expect(steps.findIndex((s) => s.id === "prep")).toBeGreaterThan(steps.findIndex((s) => s.id === "online"));
    expect(prep.run).toContain("prep-lane.sh");
    expect(prep.env?.PLACEMENT).toBe("${{ steps.online.outputs.placement }}");
    // The sparse checkout must carry the script and the rule it sources, or the step fails and the map stays.
    expect(JSON.stringify(steps.find((s) => String(s.with?.["sparse-checkout"] ?? "").includes("e2e-placement.sh"))?.with)).toContain("scripts/prep-lane.sh");
    expect(JSON.stringify(steps.find((s) => String(s.with?.["sparse-checkout"] ?? "").includes("e2e-placement.sh"))?.with)).toContain("scripts/light-lane.sh");
  });
  it("the map is the check's when it answered, the booking's otherwise: it can delay prepare-e2e, never strand it", () => {
    expect(create.outputs?.placement).toBe("${{ steps.prep.outputs.placement || steps.online.outputs.placement }}");
    expect(prep["continue-on-error"]).toBe(true);
    expect(prep["timeout-minutes"]).toBeGreaterThanOrEqual(2); // above LANE_WAIT_S (90 s)
    expect(create["timeout-minutes"]).toBeGreaterThan(prep["timeout-minutes"]! + 2); // + the PC's 2 minutes
  });
  it("prepare-e2e reads .prep before .bundle, so the check's GitHub label wins over the booking", () => {
    expect(ci.jobs["prepare-e2e"]!["runs-on"]).toContain(".prep || fromJSON(needs.hcloud.outputs.placement || '{}').bundle");
  });
});

describe("GATE-42: superseded runs cancel themselves", () => {
  it("the bar of scripts/ci-cancel-superseded.sh holds", () => {
    const r = bar("./ci-cancel-superseded.test.sh");
    expect(r.out).not.toContain("FAIL");
    expect(r.code).toBe(0);
  });
  it("the sweeper runs on every new merge group, every closed or dequeued PR and on a schedule", () => {
    expect(sweeper.on.merge_group).toEqual({ types: ["checks_requested"] });
    expect(sweeper.on.pull_request).toEqual({ types: ["closed", "dequeued"] });
    expect(JSON.stringify(sweeper.on.schedule)).toContain("*/5 * * * *");
  });
  it("a closed PR has its own concurrency group: a burst of merge groups never evicts its cancel", () => {
    expect(sweeper.concurrency?.group).toContain("github.event.pull_request.number");
    expect(sweeper.concurrency?.["cancel-in-progress"]).toBe(false);
  });
  it("a dequeued PR cancels only its merge groups, a closed one everything", () => {
    const run = JSON.stringify((sweeper.jobs.cancel as unknown as { steps: unknown[] }).steps);
    expect(run).toContain("ci-cancel-superseded.sh dequeued");
    expect(run).toContain("ci-cancel-superseded.sh pr ");
    // A closed PR's runs are found by its head and its close time, never by its commit alone.
    const script = (sweeper.jobs.cancel as unknown as { steps: Step[] }).steps.map((x) => x.run ?? "").join("\n");
    expect(script).toContain('"$PR_HEAD_REPO" "$PR_HEAD_REF" "$PR_CLOSED_AT"');
    expect(sweeper.concurrency?.group).toContain("github.event.action");
  });
  it("a closed PR enters CI's own concurrency group, with cancel-in-progress, and runs no job", () => {
    expect(closer.on.pull_request).toEqual({ types: ["closed"] });
    // Evaluate both group expressions on real event contexts, never compare their text.
    const key = (g: string | undefined, ctx: { ref: string; sha: string; pr?: number }) =>
      g!.replace(/\$\{\{(.*?)\}\}/g, (_m, e: string) =>
        String(new Function("github", `return (${e.replace(/github\.event\.pull_request\.number/g, "github.pr")})`)({ ref: ctx.ref, sha: ctx.sha, pr: ctx.pr })));
    const sha = "7c7fbcef85";
    const ciKey = (c: { ref: string; sha: string; pr?: number }) => key(ci.concurrency?.group, c);
    const closeKey = (c: { ref: string; sha: string; pr?: number }) => key(closer.concurrency?.group, c);
    // PR closed without merge: the same group as the PR's CI run, so it stops it.
    expect(closeKey({ ref: "refs/heads/feature", sha, pr: 3857 })).toBe(ciKey({ ref: "refs/pull/3857/merge", sha: "abc" }));
    // PR merged: the closed event carries ref main and the merge commit; it must not hit the push run on main.
    expect(closeKey({ ref: "refs/heads/main", sha, pr: 5007 })).not.toBe(ciKey({ ref: "refs/heads/main", sha }));
    expect(closeKey({ ref: "refs/heads/main", sha, pr: 5007 })).toBe(ciKey({ ref: "refs/pull/5007/merge", sha: "abc" }));
    expect(closer.concurrency?.["cancel-in-progress"]).toBe(true);
    for (const job of Object.values(closer.jobs)) expect(job.if).toContain("'never'");
  });
  it("CI never cancels a merge group by concurrency (the valid groups run side by side)", () => {
    expect(String(ci.concurrency?.["cancel-in-progress"])).toContain("github.event_name != 'merge_group'");
  });
});

describe("GATE-43: the light jobs of a merge group leave a lane the governor keeps paused", () => {
  const place = ci.jobs["light-placement"]!;
  const steps = place.steps ?? [];
  const lane = steps.find((s) => s.id === "lane")!;
  it("the bar of scripts/light-lane.sh holds", () => {
    const r = bar("./light-lane.test.sh");
    expect(r.out).not.toContain("FAIL");
    expect(r.code).toBe(0);
  });
  it("the check runs after the decision, for every event sent to a label of ours", () => {
    expect(steps.findIndex((s) => s.id === "lane")).toBeGreaterThan(steps.findIndex((s) => s.id === "place"));
    expect(lane.if).toContain("steps.place.outputs.label != ''");
    expect(lane.run).toContain("light-lane.sh");
    expect(lane.env?.LABEL).toBe("${{ steps.place.outputs.label }}");
    // The sparse checkout must carry the script, or the step fails and the label stays.
    expect(JSON.stringify(steps[0]?.with)).toContain("scripts/light-lane.sh");
  });
  it("the job's label is the check's answer when it succeeded (empty = GitHub), the placement's otherwise", () => {
    const out = place.outputs?.label ?? "";
    expect(out).toContain("steps.lane.outcome == 'success' && steps.lane.outputs.label");
    expect(out).toContain("steps.lane.outcome != 'success' && steps.place.outputs.label");
  });
  it("the check can delay the light jobs, never strand them: it continues on error, within the job's timeout", () => {
    expect(lane["continue-on-error"]).toBe(true);
    expect(lane["timeout-minutes"]).toBeGreaterThanOrEqual(2); // above LANE_WAIT_S (90 s)
    expect(place["timeout-minutes"]).toBeGreaterThan(lane["timeout-minutes"]!);
  });
});
