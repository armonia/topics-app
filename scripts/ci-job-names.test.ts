/**
 * The job names of ci.yml are read by the Topics server already installed: which job ran the
 * unit suite, whether a red is also a red of main, and which jobs are only summaries.
 *
 * @covers GATE-49
 */
import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { evaluate, type Ctx } from "./workflow-expression.ts";
import { ctx, runs, runShell, skipped, walkSteps, type Doc, type Event, type Step } from "./lib/ci/workflow-scenarios.ts";

const TEXT = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const parse = (t: string) => (Bun as unknown as { YAML: { parse(t: string): Doc } }).YAML.parse(t);

/** The name GitHub gives a job on this event: its `name:` evaluated, or its id. */
function jobName(doc: Doc, job: string, c: Ctx): string {
  const raw = doc.jobs[job]?.name;
  if (raw === undefined) return job;
  return raw.startsWith("${{") ? String(evaluate(raw, c)) : raw;
}

/** The names a run of this event shows. */
const namesOn = (doc: Doc, event: Event) => Object.keys(doc.jobs).filter((j) => runs(doc, j, ctx(event))).map((j) => jobName(doc, j, ctx(event)));

/** The names of the jobs that run, on a pull request, a step matching `has`. */
const namesOnPr = (doc: Doc, has: (s: Step) => boolean) => {
  const c = ctx("pull_request");
  return Object.keys(doc.jobs).filter((j) => runs(doc, j, c) && (doc.jobs[j]!.steps ?? []).some((s) => has(s) && walkSteps(doc, j, c).get(s.id ?? s.name ?? "") === true)).map((j) => jobName(doc, j, c));
};

/** "Inherited from main" is decided by job name (`red_is_of_main`): what only a PR runs must never share one with main. */
function nameGaps(text: string): string[] {
  const doc = parse(text);
  const main = new Set([...namesOn(doc, "push"), ...namesOn(doc, "merge_group")]);
  const gaps: string[] = [];
  for (const [what, has] of [
    ["unit suite", (s: Step) => !!s.run?.includes("scripts/test-touched.ts")],
    ["CI script guards", (s: Step) => s.name === "CI script guards (pull request; gates-2 runs them on merge group and push)"],
  ] as const) {
    const names = namesOnPr(doc, has);
    if (names.length !== 1) gaps.push(`${what}: ${names.length} jobs on a pull request`);
    for (const name of names) {
      if (main.has(name)) gaps.push(`${what}: \`${name}\` is also a job of main`);
      // The server drops these two as summaries: a red under such a name is not seen at all.
      if (name === "check" || name === "verdict") gaps.push(`${what}: \`${name}\` is read as a summary`);
    }
  }
  return gaps;
}

/** True when the job runs and a step of it fails. For jobs of shell only: what an action does is not played. */
function jobRed(doc: Doc, job: string, c: Ctx): boolean {
  const steps = (doc.jobs[job]?.steps ?? []) as Array<Step & { env?: Record<string, string>; uses?: string }>;
  if (!runs(doc, job, c) || steps.some((s) => s.uses)) return false;
  return steps.some((s) => {
    const env = Object.entries(s.env ?? {}).map(([k, v]) => `${k}='${String(v).includes("${{") ? String(evaluate(String(v), c) ?? "") : v}'`);
    return runShell(s.run ?? "", c, env.join("\n")).code !== 0;
  });
}

describe("the job names the installed server reads", () => {
  it("what only a pull request runs has a name of its own", () => {
    expect(nameGaps(TEXT)).toEqual([]);
  });

  it("on a push, a measuring job that never started turns `check` red", () => {
    const doc = parse(TEXT);
    expect(jobRed(doc, "check", ctx("push"))).toBe(false);
    for (const missing of ["unit", "gates", "gates-2"]) {
      const c = ctx("push");
      (c.needs as Record<string, unknown>)[missing] = skipped;
      expect(jobRed(doc, "check", c), `${missing} skipped`).toBe(true);
    }
  });
});

const HERE = join(import.meta.dir, "..");
const GIT = Bun.which("git")!;

/** The shallow list of the repository this checkout belongs to, or null: a CI clone may already have one. */
function shallowOfThisRepository(): string | null {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))) as Record<string, string>;
  const r = Bun.spawnSync([GIT, "-C", HERE, "rev-parse", "--path-format=absolute", "--git-common-dir"], { env });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  const file = join(r.stdout.toString().trim(), "shallow");
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

describe("a script of the workflow never reaches this checkout", () => {
  it("a shallow fetch lands in the throwaway repository, and .git/shallow here stays as it was", () => {
    const before = shallowOfThisRepository();
    // The command that did the damage, by its full path: the worst a script could do with PATH emptied.
    const r = runShell(`${GIT} -C "${HERE}" fetch -q --depth=1 origin +main:refs/remotes/origin/main\n${GIT} rev-parse --is-shallow-repository\n${GIT} rev-parse --show-toplevel`, ctx("push"), "");
    expect(r.code).toBe(0);
    const [shallow, toplevel] = r.out.trim().split("\n");
    expect(shallow).toBe("true");
    expect(toplevel).toContain("ci-shell-");
    expect(shallowOfThisRepository()).toBe(before);
  });

  it("no program of this computer answers by name", () => {
    for (const name of ["git", "bun", "curl", "sudo", "npm"]) expect(runShell(name, ctx("push"), "").code, name).toBe(127);
  });
});
