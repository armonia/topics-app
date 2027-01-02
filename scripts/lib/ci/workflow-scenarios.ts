/**
 * The runner, as far as the tests of ci.yml need it: what each event sees, which jobs and steps
 * run, and what a shell step answers. Shared by scripts/ci-pr-jobs.test.ts and
 * scripts/ci-job-names.test.ts.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluate, truthy, type Ctx } from "../../workflow-expression.ts";

export type Step = { name?: string; id?: string; if?: string; run?: string; uses?: string; with?: Record<string, unknown> };
export type WorkflowJob = { name?: string; if?: string; needs?: string | string[]; strategy?: { matrix?: Record<string, unknown> }; steps?: Step[] };
export type Doc = { jobs: Record<string, WorkflowJob> };

export type Event = "pull_request" | "merge_group" | "push";
export const ok = { result: "success" };
export const skipped = { result: "skipped" };

/** What every job of the run sees: `changes` answered like a small diff that touches neither e2e-critical nor tauri files. */
export function ctx(event: Event, over: { e2e?: string; tauri?: string; tauriFiles?: boolean; screens?: string; proven?: string } = {}): Ctx {
  return {
    github: {
      event_name: event,
      ref: event === "push" ? "refs/heads/main" : event === "merge_group" ? "refs/heads/gh-readonly-queue/main/pr-1-x" : "refs/pull/1/merge",
      repository: "armonia/topics-app",
      run_attempt: 1,
      event: { pull_request: { head: { repo: { full_name: "armonia/topics-app" } }, labels: [] } },
    },
    vars: {},
    runner: { environment: "github-hosted" },
    matrix: { shard: 1 },
    needs: {
      "light-placement": { ...ok, outputs: { label: "" } },
      changes: {
        ...ok,
        outputs: {
          e2e: over.e2e ?? "true",
          tauri: over.tauri ?? (event === "pull_request" && !over.tauriFiles ? "false" : "true"),
          process_groups: "true",
          macos: event === "pull_request" ? "false" : "true",
          tauri_systems: event === "pull_request" ? '["ubuntu-latest"]' : '["macos-latest","windows-latest","ubuntu-latest"]',
          proven: over.proven ?? "false",
          superseded: "",
          screens: over.screens ?? "false",
          e2e_full: "false",
        },
      },
      hcloud: skipped,
      // On a pull request prepare-e2e and client-bundle are skipped: it runs no e2e.
      "prepare-e2e": event === "pull_request" ? skipped : { ...ok, outputs: { "plan-ok": "true", shards: "" } },
      "client-bundle": event === "pull_request" ? skipped : ok,
      "process-groups": ok,
      unit: ok,
      gates: ok,
      "pr-guards": event === "pull_request" ? ok : skipped,
      "gates-2": ok,
      check: ok,
    },
    steps: {},
  };
}

export const runs = (doc: Doc, job: string, c: Ctx) => {
  const j = doc.jobs[job];
  if (!j) return false;
  return j.if === undefined ? true : truthy(evaluate(String(j.if), c));
};

/**
 * Walks a job step by step the way the runner does: each `if:` (default `success()`) is
 * evaluated with the outcomes of the steps before it, so a setup step that is skipped
 * skips everything gated on it. Every step that runs is taken as green.
 */
export function walkSteps(doc: Doc, job: string, c: Ctx): Map<string, boolean> {
  const ran = new Map<string, boolean>();
  const steps: Record<string, { outcome: string; conclusion: string }> = {};
  for (const st of doc.jobs[job]?.steps ?? []) {
    const go = truthy(evaluate(String(st.if ?? "success()"), { ...c, steps }));
    const key = st.id ?? st.name ?? st.uses ?? "";
    ran.set(key, go);
    if (st.id) steps[st.id] = { outcome: go ? "success" : "skipped", conclusion: go ? "success" : "skipped" };
  }
  return ran;
}

/** The only programs a script under test finds: the rest it calls is a function the caller stubs, or nothing. */
const PROGRAMS = ["grep"];

/**
 * A place of its own for one script: an empty repository, a fake `origin` beside it with two
 * commits, and an environment built from nothing. git is told where it works (GIT_DIR and
 * GIT_WORK_TREE win over the directory and over `-C`) and speaks the file protocol alone.
 */
function throwaway(): { dir: string; work: string; env: Record<string, string> } {
  const dir = mkdtempSync(join(tmpdir(), "ci-shell-"));
  const work = join(dir, "work");
  const origin = join(dir, "origin");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const name of PROGRAMS) symlinkSync(Bun.which(name)!, join(bin, name));
  const base = {
    HOME: dir,
    TMPDIR: dir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_AUTHOR_NAME: "ci",
    GIT_AUTHOR_EMAIL: "ci@example.invalid",
    GIT_COMMITTER_NAME: "ci",
    GIT_COMMITTER_EMAIL: "ci@example.invalid",
  };
  const git = (...args: string[]) => {
    const r = Bun.spawnSync([Bun.which("git")!, ...args], { cwd: dir, env: base });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  };
  git("init", "-q", "-b", "main", origin);
  for (const message of ["one", "two"]) git("-C", origin, "commit", "-q", "--allow-empty", "-m", message);
  git("init", "-q", "-b", "main", work);
  git("-C", work, "remote", "add", "origin", `file://${origin}`);
  return { dir, work, env: { ...base, PATH: bin, GIT_DIR: join(work, ".git"), GIT_WORK_TREE: work } };
}

/**
 * Runs a `run:` script in bash -eo pipefail (as Actions does) with stubbed tools; returns stdout + exit code.
 * Never near this checkout: the scripts of a workflow install, fetch and write (a `git fetch --depth=1`
 * here makes the whole repository shallow), so each runs in a throwaway() that is removed after it.
 */
export function runShell(script: string, c: Ctx, prelude: string): { out: string; code: number } {
  const g = c.github as Record<string, string>;
  const body = script.replace(/\$\{\{\s*github\.event_name\s*\}\}/g, g.event_name).replace(/\$\{\{\s*github\.base_ref\s*\}\}/g, "main");
  if (/\$\{\{/.test(body)) throw new Error(`unrendered expression in: ${body}`);
  const place = throwaway();
  try {
    const r = Bun.spawnSync([Bun.which("bash")!, "--noprofile", "--norc", "-eo", "pipefail", "-c", `${prelude}\n${body}`], { cwd: place.work, env: place.env });
    return { out: r.stdout.toString(), code: r.exitCode ?? -1 };
  } finally {
    rmSync(place.dir, { recursive: true, force: true });
  }
}
