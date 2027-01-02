/**
 * The organisation runs 20 hosted jobs at once: the ceiling of each event, read from the
 * workflows (scripts/ci-job-peak.ts). A new job or a wider matrix that goes past one is red
 * here, before it makes the merge queue wait.
 *
 * @covers GATE-49
 */
import { afterAll, describe, expect, it } from "bun:test";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measure, width } from "./ci-job-peak.ts";
import { evaluate, truthy, type Ctx } from "./workflow-expression.ts";

const WORKFLOWS = join(import.meta.dir, "..", ".github", "workflows");

/**
 * Per scenario: every workflow of the event together, and ci.yml alone. A push to main keeps
 * a little room: a small housekeeping job there is no reason to drop a group of the queue.
 */
const BUDGET: Record<string, { all: number; ci: number }> = {
  "PR normal": { all: 6, ci: 4 },
  "PR UI": { all: 8, ci: 5 },
  "PR wide": { all: 17, ci: 10 },
  merge_group: { all: 18, ci: 16 },
  "push main (judged by the queue)": { all: 18, ci: 3 },
  "push main (not judged)": { all: 24, ci: 10 },
  "nightly e2e": { all: 2, ci: 0 },
};

function over(dir: string): string[] {
  return measure(dir).flatMap((row) => {
    const limit = BUDGET[row.scenario]!;
    const ci = row.workflows.ci?.peak ?? 0;
    return [
      ...(row.peak > limit.all ? [`${row.scenario}: ${row.peak} jobs at once, at most ${limit.all}`] : []),
      ...(ci > limit.ci ? [`${row.scenario}: ci.yml holds ${ci}, at most ${limit.ci}`] : []),
    ];
  });
}

const scratch: string[] = [];
afterAll(() => scratch.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** The workflows with one edit in one file: the edit must change it. */
function mutated(file: string, from: string | RegExp, to: string): string {
  const dir = mkdtempSync(join(tmpdir(), "ci-job-peak-"));
  scratch.push(dir);
  cpSync(WORKFLOWS, dir, { recursive: true });
  const text = readFileSync(join(dir, file), "utf8");
  const next = text.replace(from, to);
  expect(next).not.toBe(text);
  writeFileSync(join(dir, file), next);
  return dir;
}

describe("the jobs of an event fit the machines of the organisation", () => {
  it("every scenario is within its ceiling, and every ceiling has its scenario", () => {
    expect(measure(WORKFLOWS).map((r) => r.scenario).sort()).toEqual(Object.keys(BUDGET).sort());
    expect(over(WORKFLOWS)).toEqual([]);
  });

  it("mutation: the unit suite cut in shards again, red", () => {
    const dir = mutated("ci.yml", "  unit:\n", "  unit:\n    strategy:\n      matrix:\n        shard: [0, 1, 2, 3, 4, 5, 6, 7]\n");
    expect(over(dir)).toContain("PR normal: ci.yml holds 11, at most 4");
  });

  it("mutation: the night without its cap, red", () => {
    const dir = mutated("e2e-nightly.yml", "      max-parallel: 2\n", "");
    expect(over(dir)).toEqual(["nightly e2e: 4 jobs at once, at most 2"]);
  });

  it("mutation: the empty macOS and Linux legs of the sidecar smoke back, red", () => {
    const dir = mutated("sidecar-smoke.yml", "os: [windows-latest]", "os: [ubuntu-latest, macos-latest, windows-latest]");
    expect(over(dir)).toContain("PR wide: 19 jobs at once, at most 17");
  });
});

type Job = Parameters<typeof width>[0];
type Workflow = { on?: { push?: { branches?: string[] } | null }; concurrency?: { "cancel-in-progress"?: boolean | string }; jobs: Record<string, Job> };

/** Legs queued behind `max-parallel` on a branch where the next push cancels the run: they may never start. */
function legsLeftBehind(dir: string): string[] {
  const out: string[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".yml"))) {
    const wf = (Bun as unknown as { YAML: { parse(t: string): Workflow } }).YAML.parse(readFileSync(join(dir, file), "utf8"));
    for (const branch of wf.on?.push?.branches ?? []) {
      const ctx = { github: { event_name: "push", ref: `refs/heads/${branch}` }, vars: {} } as unknown as Ctx;
      const cancel = wf.concurrency?.["cancel-in-progress"];
      if (!(typeof cancel === "string" ? truthy(evaluate(cancel, ctx)) : !!cancel)) continue;
      for (const [name, job] of Object.entries(wf.jobs)) {
        const cap = job.strategy?.["max-parallel"];
        if (cap === undefined) continue;
        const legs = width({ ...job, strategy: { ...job.strategy, "max-parallel": undefined } }, ctx);
        if (width(job, ctx) < legs) out.push(`${file} ${name} on ${branch}: ${width(job, ctx)} of ${legs} legs at a time, and a push cancels the run`);
      }
    }
  }
  return out;
}

describe("a capped matrix gets to start every leg", () => {
  it("no push cancels a run whose last legs still wait for their turn", () => {
    expect(legsLeftBehind(WORKFLOWS)).toEqual([]);
  });
});
