/**
 * The merge lane: a merge group never queues its light jobs behind pull requests.
 *
 * 18/12/2026, from 17:16 nothing reached main: five merge groups had `changes`, `gates` and the
 * other light jobs queued on `permanent-light` since 17:12Z behind 33 pull_request runs, because
 * its 4 runners were busy and GitHub serves a label's jobs in arrival order. So a merge group asks
 * for a label reserved to it (vars.MERGE_LIGHT_LABEL, default `permanent-merge`), a pull request
 * keeps `permanent-light`.
 *
 * This test reads the REAL chain off ci.yml, no copy of it: the `MERGE_POOL` env of the two steps
 * of `light-placement` (evaluated from the workflow), the real scripts/light-placement.sh and
 * scripts/light-lane.sh run on a fake runner list, the job's `outputs.label`, and then the
 * `runs-on` of EVERY job that reads that label, for merge_group and for pull_request. pr-overlap.yml
 * (the `overlap` job, pull_request only) is checked too. Each guard has a mutation that turns it red.
 *
 * @covers GATE-25, GATE-43
 */
import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluate, truthy, type Ctx } from "./workflow-expression.ts";

type Step = { id?: string; if?: string; env?: Record<string, string> };
type Job = { "runs-on"?: string; outputs?: Record<string, string>; steps?: Step[]; strategy?: { matrix?: Record<string, unknown> } };
type Doc = { on?: Record<string, unknown>; jobs: Record<string, Job> };

const root = join(import.meta.dir, "..");
const CI = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
const OVERLAP = readFileSync(join(root, ".github/workflows/pr-overlap.yml"), "utf8");
const parse = (t: string) => (Bun as unknown as { YAML: { parse(t: string): Doc } }).YAML.parse(t);
const LABEL_REF = "needs.light-placement.outputs.label";

type Event = "pull_request" | "merge_group";
type Runner = { status: "online" | "offline"; busy: boolean; labels: string[] };

/** The light jobs of ci.yml, a FIXED list (not read from the file under test, so a mutated ci.yml cannot drop one from the check). */
const LIGHT_JOBS = ["changes", "pr-unit", "unit-shard", "process-groups", "gates", "gates-2", "growth", "ink-budget", "living-doc", "tauri"];

const merge = (n: number, busy = false, label = "permanent-merge"): Runner[] =>
  Array.from({ length: n }, () => ({ status: "online" as const, busy, labels: [label] }));

/** 18/12 17:16: the 4 light runners busy, the hosted queue not empty, the merge runners (4) idle and reserved to merge groups. */
const JAM: Runner[] = [
  ...Array.from({ length: 4 }, () => ({ status: "online" as const, busy: true, labels: ["permanent-light"] })),
  ...merge(4),
];

/**
 * The pull request side of the same morning: one light runner idle, so the lane check, which runs on
 * every event since main's card 3e3dda94, keeps permanent-light open. With all four busy it sends a
 * pull request to GitHub instead (tested below): never to the merge lane either way.
 */
const PR_OPEN: Runner[] = [{ status: "online", busy: false, labels: ["permanent-light"] }, ...JAM.slice(1)];
const LIGHT_BUSY = JAM.slice(0, 4);

function ctx(event: Event, vars: Record<string, string>, label = ""): Ctx {
  return {
    github: {
      event_name: event,
      repository: "armonia/topics-app",
      event: { pull_request: { number: 1, head: { repo: { full_name: "armonia/topics-app" } }, labels: [] } },
    },
    vars,
    matrix: { os: "ubuntu-latest" },
    needs: { "light-placement": { result: "success", outputs: { label } } },
    steps: {},
    secrets: {},
  };
}

/** Runs a real script (sourced, `main` called) with the GitHub API played by `runners`; prints its answer. */
function runScript(script: string, env: Record<string, string>, runners: Runner[], args: string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), "merge-lane-"));
  const list = { runners: runners.map((r, i) => ({ id: i + 1, name: `r${i + 1}`, status: r.status, busy: r.busy, labels: r.labels.map((name) => ({ name })) })) };
  writeFileSync(join(dir, "runners.json"), JSON.stringify(list));
  // One active run with hosted jobs queued: the hosted cap is full, as on 18/12.
  writeFileSync(join(dir, "jobs.json"), JSON.stringify({ total_count: 3, jobs: [1, 2, 3].map(() => ({ status: "queued", labels: ["ubuntu-24.04"] })) }));
  const fake = `
source ${JSON.stringify(join(root, "scripts", script))}
export GITHUB_REPOSITORY=armonia/topics-app GH_TOKEN=fake FAKE=${JSON.stringify(dir)} LANE_WAIT_S=0 POLL_S=0
pause() { :; }
gh_api() {
  case "$1 $2" in
    "GET /actions/runners?"*) cat "$FAKE/runners.json" ;;
    "GET /actions/runs?status=queued"*) echo '{"workflow_runs":[{"id":1,"created_at":"2026-12-18T17:12:00Z"}]}' ;;
    "GET /actions/runs?"*) echo '{"workflow_runs":[]}' ;;
    "GET /actions/runs/1/jobs"*) cat "$FAKE/jobs.json" ;;
    *) return 22 ;;
  esac
}
gh_root() { return 22; }
main "$@"`;
  const r = Bun.spawnSync(["bash", "-c", fake, "fake", ...args], { env: { PATH: process.env.PATH ?? "", HOME: dir, ...env } });
  return r.stdout.toString().trim();
}

/** The label `light-placement` hands on, as ci.yml computes it: both steps and the job's outputs, from the workflow. */
export function placementLabel(doc: Doc, event: Event, vars: Record<string, string>, runners: Runner[]): string {
  const job = doc.jobs["light-placement"];
  const step = (id: string) => job.steps?.find((s) => s.id === id);
  const envOf = (s: Step | undefined, c: Ctx) =>
    Object.fromEntries(Object.entries(s?.env ?? {}).map(([k, v]) => [k, String(v).includes("${{") ? String(evaluate(String(v), c) ?? "") : String(v)]));
  const c = ctx(event, vars);
  const steps: Record<string, { outcome: string; outputs: Record<string, string> }> = {};
  const place = step("place");
  steps.place = { outcome: "success", outputs: { label: runScript("light-placement.sh", envOf(place, c), runners) } };
  const lane = step("lane");
  const lc = { ...c, steps };
  if (lane && truthy(evaluate(String(lane.if ?? "true"), lc))) {
    const env = envOf(lane, lc);
    steps.lane = { outcome: "success", outputs: { label: runScript("light-lane.sh", env, runners, [env.LABEL ?? ""]) } };
  } else steps.lane = { outcome: "skipped", outputs: {} };
  return String(evaluate(String(job.outputs?.label ?? "''"), { ...c, steps }) ?? "");
}

/** Every job of the given ci.yml whose runs-on reads light-placement's label. */
export function lightJobs(doc: Doc): string[] {
  return Object.entries(doc.jobs).filter(([, j]) => String(j["runs-on"] ?? "").includes(LABEL_REF)).map(([n]) => n);
}

/** The jobs that do not ask for `want` on `event`, as "<event>: <job> asks <label>". */
export function laneGaps(text: string, event: Event, want: string, vars: Record<string, string> = {}, runners: Runner[] = JAM): string[] {
  const doc = parse(text);
  const label = placementLabel(doc, event, vars, runners);
  const gaps: string[] = [];
  // The fixed list: a job that stops reading the label (or vanishes) is a gap, never skipped.
  for (const name of LIGHT_JOBS) {
    if (!doc.jobs[name]) {
      gaps.push(`${event}: ${name} missing`);
      continue;
    }
    const raw = String(doc.jobs[name]["runs-on"] ?? "");
    const got = raw.includes("${{") ? String(evaluate(raw, ctx(event, vars, label)) ?? "") : raw;
    if (got !== want) gaps.push(`${event}: ${name} asks ${got || "(nothing)"}`);
  }
  return gaps;
}

describe("the light jobs of ci.yml: merge lane on merge_group, permanent-light on pull_request", () => {
  const doc = parse(CI);

  it("the fixed list is exactly the light jobs of ci.yml (a new light job must be added to it)", () => {
    expect(lightJobs(doc).sort()).toEqual([...LIGHT_JOBS].sort());
  });

  it("merge_group: every light job asks for the reserved label (permanent-merge), even with every permanent-light runner busy", () => {
    expect(laneGaps(CI, "merge_group", "permanent-merge")).toEqual([]);
  });

  it("pull_request: every light job asks for permanent-light", () => {
    expect(laneGaps(CI, "pull_request", "permanent-light", {}, PR_OPEN)).toEqual([]);
  });

  it("pull_request with every light runner busy: GitHub, as on main, never the merge lane", () => {
    expect(placementLabel(doc, "pull_request", {}, JAM)).toBe("");
  });

  it("the label comes from configuration: vars.MERGE_LIGHT_LABEL renames it, pull requests unchanged", () => {
    const custom: Runner[] = [...PR_OPEN.slice(0, 4), ...merge(2, false, "node-merge")];
    expect(laneGaps(CI, "merge_group", "node-merge", { MERGE_LIGHT_LABEL: "node-merge" }, custom)).toEqual([]);
    expect(laneGaps(CI, "pull_request", "permanent-light", { MERGE_LIGHT_LABEL: "node-merge" }, custom)).toEqual([]);
  });

  it("no merge runner online: a merge group never asks for a label nobody serves", () => {
    expect(placementLabel(doc, "merge_group", {}, LIGHT_BUSY)).not.toBe("permanent-merge");
    const paused: Runner[] = [...LIGHT_BUSY, ...Array.from({ length: 4 }, () => ({ status: "offline" as const, busy: false, labels: ["permanent-merge"] }))];
    expect(placementLabel(doc, "merge_group", {}, paused)).not.toBe("permanent-merge");
  });

  it("merge runners busy, or fewer than two idle: GitHub by the usual rule, never all the jobs on one runner (run 50552844487)", () => {
    expect(placementLabel(doc, "merge_group", {}, [...LIGHT_BUSY, ...merge(4, true)])).not.toBe("permanent-merge");
    expect(placementLabel(doc, "merge_group", {}, [...LIGHT_BUSY, ...merge(1), ...merge(3, true)])).not.toBe("permanent-merge");
    expect(placementLabel(doc, "merge_group", {}, [...LIGHT_BUSY, ...merge(2), ...merge(2, true)])).toBe("permanent-merge");
  });

  it("the permanent-light runners are untouched: ci-runners.sh adds m* runners and keeps l* on permanent-light", () => {
    const sh = readFileSync(join(root, "deploy/permanent-node/ci-runners.sh"), "utf8");
    expect(sh).toContain("      l*) l=permanent-light ;;");
    expect(sh).toContain("      m*) l=$MERGE_LABEL ;;");
    expect(sh).toContain('N_LIGHT=${N_LIGHT:-2}');
  });

  it("vars.MERGE_LIGHT_LABEL = '-' turns the lane off", () => {
    expect(placementLabel(doc, "merge_group", { MERGE_LIGHT_LABEL: "-" }, JAM)).not.toBe("permanent-merge");
  });

  it("a pull request never takes the merge lane, even with the merge runner idle", () => {
    expect(placementLabel(doc, "pull_request", {}, PR_OPEN)).toBe("permanent-light");
  });

  it("mutation: a light job pinned to permanent-light, red on merge_group", () => {
    const at = CI.indexOf("\n  gates:\n");
    const m = CI.slice(0, at) + CI.slice(at).replace(/^ {4}runs-on: .*$/m, "    runs-on: permanent-light");
    expect(m).not.toBe(CI);
    expect(laneGaps(m, "merge_group", "permanent-merge")).toContain("merge_group: gates asks permanent-light");
  });

  it("mutation: MERGE_POOL not passed to the placement, red on merge_group", () => {
    const m = CI.replace(/\n {10}# The merge lane \(header above\): '-' turns it off\.\n {10}MERGE_POOL: .*\n/, "\n          MERGE_POOL: ''\n");
    expect(m).not.toBe(CI);
    expect(laneGaps(m, "merge_group", "permanent-merge").length).toBeGreaterThan(0);
  });
});

describe("pr-overlap.yml: the overlap job", () => {
  const doc = parse(OVERLAP);

  it("runs on pull_request only, so a merge group never waits on it", () => {
    expect(Object.keys(doc.on ?? {})).toEqual(["pull_request"]);
  });

  it("pull_request: asks for permanent-light", () => {
    expect(evaluate(String(doc.jobs.overlap["runs-on"]), ctx("pull_request", {}))).toBe("permanent-light");
  });
});
