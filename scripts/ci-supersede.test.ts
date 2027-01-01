/**
 * The tip of main is judged in full, a commit a burst left behind is superseded,
 * and the verdict of the tip reaches every commit it superseded, also through a
 * tip that was itself superseded before its run started.
 *
 * @covers GATE-22, GATE-28, GATE-33
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { decide } from "./release-gate.ts";
import { previousPushIsGreen } from "./ci-changes.ts";
import { evaluate, truthy, type Ctx } from "./workflow-expression.ts";
import { eventVerdict, inheritTargets, isSkipCi, main, measuredTip, mustRun, queueProof, queueProofRun, runVerdict, supersededBy, VERDICT_CONTEXT, type Commit, type Fetcher } from "./ci-supersede.ts";

const sha = (n: number) => String(n).padStart(40, "0");
/** First-parent chain, tip first: commit n has parent n-1. */
const chain = (n: number, skipCi: number[] = []): Commit[] =>
  Array.from({ length: n }, (_, i) => {
    const k = n - i;
    return { sha: sha(k), message: skipCi.includes(k) ? "chore: shard durations [skip ci]" : `feat: ${k}`, parent: k > 1 ? sha(k - 1) : null };
  });

describe("which commit is the tip CI must judge", () => {
  it("skips the [skip ci] commits on top, like auto-bump", () => {
    expect(isSkipCi("x [skip ci]")).toBe(true);
    expect(isSkipCi("x [CI SKIP]")).toBe(true);
    expect(isSkipCi("feat: skip ci later")).toBe(false);
    expect(measuredTip(chain(5, [5, 4]))).toBe(sha(3));
  });

  it("the tip is never superseded, an older commit is", () => {
    const c = chain(5);
    expect(supersededBy(sha(5), c)).toBeNull();
    expect(supersededBy(sha(3), c)).toBe(sha(5));
  });

  it("a commit with only [skip ci] commits above it is the tip, and runs in full", () => {
    expect(supersededBy(sha(3), chain(5, [5, 4]))).toBeNull();
  });

  it("a commit that is not on main (force push) is not superseded: full run", () => {
    expect(supersededBy("f".repeat(40), chain(5))).toBeNull();
  });
});

describe("who inherits the verdict of a full run", () => {
  it("every commit the run's SHA superseded, and nothing else", () => {
    const marks: Record<string, string> = { [sha(4)]: sha(5), [sha(3)]: sha(5) };
    expect(inheritTargets(sha(5), chain(6), (s) => marks[s] ?? null)).toEqual([sha(4), sha(3)]);
  });

  it("flows through a tip that was itself superseded before its run started", () => {
    // 2 and 3 were superseded by 4, then 4 was superseded by 6 before it ran.
    const marks: Record<string, string> = { [sha(4)]: sha(6), [sha(3)]: sha(4), [sha(2)]: sha(4) };
    expect(inheritTargets(sha(6), chain(6), (s) => marks[s] ?? null)).toEqual([sha(4), sha(3), sha(2)]);
  });

  it("does not stop at a commit judged by its own full run in between", () => {
    // 5 started first and ran in full; 3 started late, when 6 was already the tip.
    const marks: Record<string, string> = { [sha(3)]: sha(6) };
    expect(inheritTargets(sha(6), chain(6), (s) => marks[s] ?? null)).toEqual([sha(3)]);
  });

  it("never takes a commit superseded by somebody else", () => {
    const marks: Record<string, string> = { [sha(3)]: sha(7) };
    expect(inheritTargets(sha(6), chain(7), (s) => marks[s] ?? null)).toEqual([]);
  });
});

/** A GitHub API in memory: main's commits, commit statuses (newest first), push runs and their jobs. */
function fakeGithub(commits: Commit[]) {
  const statuses = new Map<string, { context: string; state: string; description: string }[]>();
  const runs = new Map<string, { id: number; status: string; conclusion: string | null; event: string; head_branch: string }>();
  const jobs = new Map<number, { name: string; status: string }[]>();
  const fetcher: Fetcher = async (url, init) => {
    const json = (body: unknown) => ({ ok: true, json: async () => body });
    let m: RegExpExecArray | null;
    if (init.method === "POST" && (m = /\/statuses\/([0-9a-f]{40})$/.exec(url))) {
      const b = JSON.parse(init.body ?? "{}") as { context: string; state: string; description: string };
      statuses.set(m[1]!, [b, ...(statuses.get(m[1]!) ?? [])]);
      return json({});
    }
    if (url.includes("/commits?sha=main")) return json(commits.map((c) => ({ sha: c.sha, commit: { message: c.message }, parents: c.parent ? [{ sha: c.parent }] : [] })));
    if ((m = /\/commits\/([0-9a-f]{40})\/statuses/.exec(url))) return json(statuses.get(m[1]!) ?? []);
    if ((m = /head_sha=([0-9a-f]{40})/.exec(url))) {
      const r = runs.get(m[1]!);
      return json({ workflow_runs: r ? [r] : [] });
    }
    if ((m = /\/runs\/(\d+)\/jobs/.exec(url))) return json({ jobs: jobs.get(Number(m[1])) ?? [] });
    return { ok: false, json: async () => ({}) };
  };
  const status = (s: string) => statuses.get(s)?.[0];
  return { fetcher, statuses, runs, jobs, status };
}

const quiet = async () => {};
const env = (fn: () => Promise<unknown>) => async () => {
  const keep = { repo: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN, out: process.env.GITHUB_OUTPUT };
  process.env.GITHUB_REPOSITORY = "o/r";
  process.env.GITHUB_TOKEN = "t";
  delete process.env.GITHUB_OUTPUT;
  try {
    await fn();
  } finally {
    process.env.GITHUB_REPOSITORY = keep.repo;
    process.env.GITHUB_TOKEN = keep.token;
    if (keep.out !== undefined) process.env.GITHUB_OUTPUT = keep.out;
  }
};
const BLOCKING = ["changes", "unit", "process-groups", "gates", "pr-guards", "gates-2", "ink-budget", "quarantine-cap", "check", "hcloud", "prepare-e2e", "e2e", "tauri"];
const fullGreen: Record<string, { result: string; outputs?: Record<string, string> }> = Object.fromEntries(BLOCKING.map((j) => [j, { result: "success" }]));
/** A proven tree: changes skips everything it already saw green (ci.yml, the `proven != 'true'` jobs). */
const proven = { ...fullGreen, changes: { result: "success", outputs: { proven: "true", e2e: "false", tauri: "false", process_groups: "false" } }, ...Object.fromEntries(["unit", "gates", "pr-guards", "check", "hcloud", "process-groups", "tauri"].map((j) => [j, { result: "skipped" }])) };

describe("an inherited green is not a tested green", () => {
  it(
    "C2 broken and fixed by C3: C2 inherits a non-blocking green that no reader takes as tested",
    env(async () => {
      const gh = fakeGithub(chain(3));
      // C2's run started after C3 landed: superseded, marked, then cancelled by its own job.
      await main(["check", "--sha", sha(2), "--url", "u"], gh.fetcher, quiet);
      expect(gh.status(sha(2))?.state).toBe("pending");
      gh.runs.set(sha(2), { id: 2, status: "completed", conclusion: "cancelled", event: "push", head_branch: "main" });
      // C3 runs in full, green, and writes its verdict on C2.
      await main(["inherit", "--sha", sha(3), "--needs", JSON.stringify(fullGreen), "--url", "u"], gh.fetcher, quiet);
      expect(gh.status(sha(2))?.state).toBe("success");
      expect(gh.status(sha(2))?.description).toStartWith("untested, non-blocking");

      // Every reader of "is C2 green": none says yes.
      expect(await previousPushIsGreen("o/r", sha(2), "t", gh.fetcher)).toBe(false);
      const gate = decide({ tipSha: sha(2), tipMessage: "feat: 2", measuredSha: sha(2), changedSinceMeasured: [], branch: "main", run: { status: "completed", conclusion: "cancelled", head_sha: sha(2), head_branch: "main" } });
      expect(gate.publish).toBe(false);
    }),
  );

  it("the superseded run cancels itself, so its conclusion is never success", () => {
    const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
    const step = workflow.slice(workflow.indexOf("- name: Cancel this superseded run"), workflow.indexOf("- name: Decide which heavy jobs"));
    expect(step).toContain("steps.supersede.outputs.superseded == 'true'");
    expect(step).toContain('gh run cancel "$GITHUB_RUN_ID"');
    expect(step).toContain("exit 1"); // a cancel that did not land is red, never green
  });

  it("a red tip hands its failure down, the bisect starts there", async () => {
    expect(runVerdict({ ...fullGreen, e2e: { result: "failure" } })).toBe("failure");
  });
});

describe("the verdict covers every blocking job of ci.yml", () => {
  type Job = { needs?: string | string[]; "continue-on-error"?: unknown };
  const doc = (Bun as unknown as { YAML: { parse(text: string): { jobs: Record<string, Job> } } }).YAML.parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));

  /** Non-blocking only with a literal `continue-on-error: true`: an expression (`${{ matrix.optional }}`) may fail a leg, so it blocks. */
  const isBlocking = (j: Job) => j["continue-on-error"] !== true;

  it("a job whose continue-on-error is an expression counts as blocking", () => {
    expect(isBlocking({ "continue-on-error": "${{ matrix.optional }}" })).toBe(true);
    expect(isBlocking({})).toBe(true);
    expect(isBlocking({ "continue-on-error": true })).toBe(false);
  });

  it("inherit-verdict needs every blocking job (a new one added to ci.yml must go there too)", () => {
    const blocking = Object.entries(doc.jobs).filter(([name, j]) => !["inherit-verdict", "verdict"].includes(name) && isBlocking(j)).map(([name]) => name);
    const needs = [doc.jobs["inherit-verdict"]!.needs ?? []].flat();
    expect(blocking.filter((j) => !needs.includes(j))).toEqual([]);
    expect(blocking.sort()).toEqual([...BLOCKING].sort());
  });

  it("growth (a step of gates-2) red on a proven tip: the commits below inherit failure", () => {
    expect(runVerdict({ ...proven, "gates-2": { result: "failure" } })).toBe("failure");
  });

  // A `needs` cannot say "this one had to run": a job skipped by a broken `if` must not read as green.
  it("a job the event had to run, and that was skipped, is a red", () => {
    const skip = (job: string, base = fullGreen) => ({ ...base, [job]: { result: "skipped" } });
    const node = { permanentNode: true, pc: false };
    for (const job of ["unit", "gates", "check", "gates-2", "process-groups", "hcloud", "prepare-e2e", "e2e", "tauri"]) {
      expect(eventVerdict(skip(job), "merge_group", node), job).toEqual({ state: "failure", red: [`${job} (skipped on merge_group)`] });
    }
    for (const job of ["unit", "gates", "check", "pr-guards", "ink-budget", "process-groups"]) {
      expect(eventVerdict(skip(job), "pull_request", node).state, job).toBe("failure");
    }
  });

  it("a job skipped on purpose stays green", () => {
    const skip = (job: string, base = fullGreen) => ({ ...base, [job]: { result: "skipped" } });
    const node = { permanentNode: true, pc: false };
    for (const job of ["pr-guards", "ink-budget", "quarantine-cap"]) expect(eventVerdict(skip(job), "merge_group", node).state, job).toBe("success");
    // No machine of ours is on (PERMANENT_NODE_CI=0, PC_CI=0): there is nothing to place.
    expect(eventVerdict(skip("hcloud"), "merge_group", { permanentNode: false, pc: false }).state).toBe("success");
    for (const job of ["gates-2", "hcloud", "prepare-e2e", "e2e", "tauri", "quarantine-cap"]) expect(eventVerdict(skip(job), "pull_request", node).state, job).toBe("success");
    // A pull request that reaches no process-group file.
    const changes = { result: "success", outputs: { process_groups: "false" } };
    expect(eventVerdict({ ...skip("process-groups"), changes }, "pull_request", node).state).toBe("success");
  });

  it("the rule of the skips says what the `if` of each job says", () => {
    const full = (Bun as unknown as { YAML: { parse(t: string): { jobs: Record<string, { if?: string }> } } }).YAML.parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
    const wrong: string[] = [];
    const bool = ["true", "false"];
    for (const event of ["pull_request", "merge_group", "push"]) {
      // The queue answers "everything" (ci-changes.ts); only a push can be proven.
      const answers = event === "merge_group" ? ["true"] : bool;
      for (const proven of event === "push" ? bool : ["false"])
        for (const e2e of answers)
          for (const groups of answers)
            for (const tauri of answers)
              for (const e2eFull of event === "merge_group" ? ["false"] : bool)
                for (const [permanentNode, pc] of [[true, false], [false, false], [false, true]] as const) {
                  const outputs = { proven, e2e, process_groups: groups, tauri, e2e_full: e2eFull };
                  const needs = Object.fromEntries(BLOCKING.map((j) => [j, { result: "success", outputs: j === "changes" ? outputs : {} }]));
                  const vars = { PERMANENT_NODE_CI: permanentNode ? "1" : "0", PC_CI: pc ? "1" : "0" };
                  const c = { github: { event_name: event }, vars, needs } as unknown as Ctx;
                  const expected = mustRun(needs, event, { permanentNode, pc });
                  for (const job of BLOCKING) {
                    const text = full.jobs[job]!.if;
                    const runs = text === undefined || truthy(evaluate(String(text), c));
                    if (runs !== expected.includes(job)) wrong.push(`${job} on ${event} ${JSON.stringify({ ...outputs, ...vars })}: if says ${runs}`);
                  }
                }
    }
    expect(wrong.slice(0, 5)).toEqual([]);
  });

  it("ci.yml hands the two machine variables to the verdict and to the inherited one", () => {
    const text = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
    expect(text.split("          PERMANENT_NODE_CI: ${{ vars.PERMANENT_NODE_CI || '1' }}\n          PC_CI: ${{ vars.PC_CI }}\n").length - 1).toBe(2);
  });

  it("the inherited verdict of a push says the same, also on a proven tree", async () => {
    const gh = fakeGithub(chain(3));
    await env(async () => {
      await main(["inherit", "--sha", sha(3), "--needs", JSON.stringify({ ...proven, "gates-2": { result: "skipped" } }), "--url", "u"], gh.fetcher, quiet);
    })();
    expect(gh.statuses.get(sha(3))?.find((st) => st.context === "ci/tip-verdict")?.state).toBe("failure");
  });

  it("a proven tip (check and the rest skipped on purpose) is green", () => {
    expect(runVerdict(proven)).toBe("success");
  });

  it("a job skipped on purpose by changes is green, a cancelled one never", () => {
    expect(runVerdict({ ...fullGreen, tauri: { result: "skipped" }, "process-groups": { result: "skipped" } })).toBe("success");
    expect(runVerdict({ ...fullGreen, "prepare-e2e": { result: "cancelled" }, e2e: { result: "skipped" } })).toBe("failure");
    expect(runVerdict({ ...fullGreen, changes: { result: "failure" } })).toBe("failure");
    // changes skipped or cancelled with everything else skipped/green: nothing was judged, red.
    expect(runVerdict({ ...fullGreen, changes: { result: "skipped" } })).toBe("failure");
    expect(runVerdict({})).toBe("failure");
  });

  it("verdict: a skipped tauri is green on a pull request, red on a merge group", () => {
    const skipped = { ...fullGreen, tauri: { result: "skipped" } };
    expect(eventVerdict(skipped, "pull_request").state).toBe("success");
    expect(eventVerdict(skipped, "merge_group")).toEqual({ state: "failure", red: ["tauri (skipped on merge_group)"] });
    expect(eventVerdict({ ...fullGreen, tauri: { result: "success" } }, "merge_group").state).toBe("success");
    expect(eventVerdict({ ...fullGreen, tauri: { result: "failure" } }, "pull_request")).toEqual({ state: "failure", red: ["tauri"] });
  });

  it("verdict: ci.yml hands the event to the verdict step", () => {
    const doc = (Bun as unknown as { YAML: { parse(t: string): { jobs: Record<string, { steps?: { run?: string }[] }> } } }).YAML.parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
    const run = doc.jobs.verdict?.steps?.map((st) => st.run ?? "").find((r) => r.includes("ci-supersede.ts verdict")) ?? "";
    expect(run).toContain('--event "${{ github.event_name }}"');
  });

  it("verdict CLI: tauri skipped on a merge group exits 1, on a pull request 0", async () => {
    const needs = JSON.stringify({ ...fullGreen, tauri: { result: "skipped" } });
    expect(await main(["verdict", "--needs", needs, "--event", "merge_group"])).toBe(1);
    expect(await main(["verdict", "--needs", needs, "--event", "pull_request"])).toBe(0);
  });
});

describe("the merge queue (T6): a full suite per group, one required check", () => {
  type Job = { name?: string; needs?: string | string[]; if?: string; "continue-on-error"?: unknown };
  type Doc = { on: Record<string, { types?: string[] } | null>; concurrency: { "cancel-in-progress": string }; jobs: Record<string, Job> };
  const parse = (text: string) => (Bun as unknown as { YAML: { parse(t: string): Doc } }).YAML.parse(text);
  const text = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const doc = parse(text);
  const verdictNeedsAll = (d: Doc) => {
    const blocking = Object.entries(d.jobs).filter(([n, j]) => !["inherit-verdict", "verdict"].includes(n) && j["continue-on-error"] !== true).map(([n]) => n);
    const needs = [d.jobs.verdict?.needs ?? []].flat();
    return blocking.filter((j) => !needs.includes(j));
  };
  /** What would let the verdict job pass, or never run, while a blocking job is red. */
  const verdictHardened = (t: string): string[] => {
    const d = parse(t);
    const v = d.jobs.verdict as Job & { steps?: { run?: string }[] };
    const bad: string[] = [];
    if (v?.name !== "verdict") bad.push("name");
    if (v?.["continue-on-error"] !== undefined) bad.push("continue-on-error");
    const cond = String(v?.if ?? "");
    if (!cond.includes("always()") || !cond.includes("'merge_group'") || !cond.includes("'pull_request'")) bad.push("if");
    const runs = (v?.steps ?? []).map((s) => s.run ?? "").filter(Boolean);
    const step = runs.find((r) => r.includes("scripts/ci-supersede.ts verdict --needs"));
    if (!step || step.trim() !== 'bun run scripts/ci-supersede.ts verdict --needs "$NEEDS" --event "${{ github.event_name }}"' || /\|\||;\s*true|exit 0/.test(runs.join("\n"))) bad.push("step");
    return bad;
  };
  const triggers = (d: Doc) => d.on.merge_group?.types ?? [];

  it("ci.yml starts on checks_requested of a merge group", () => {
    expect(triggers(doc)).toEqual(["checks_requested"]);
    // Mutation: the trigger removed, the same assertion turns red.
    expect(triggers(parse(text.replace(/\n  merge_group:\n    types: \[checks_requested\]\n/, "\n")))).toEqual([]);
  });

  it("a merge group is never cancelled by the workflow, only by the queue", () => {
    expect(doc.concurrency["cancel-in-progress"]).toContain("github.event_name != 'merge_group'");
  });

  it("the check is named verdict, runs on pull_request and merge_group even when a job failed, and needs every blocking job", () => {
    const v = doc.jobs.verdict!;
    expect(v.name).toBe("verdict");
    expect(v.if).toContain("always()");
    expect(v.if).toContain("'pull_request'");
    expect(v.if).toContain("'merge_group'");
    expect(verdictNeedsAll(doc)).toEqual([]);
    expect(verdictHardened(text)).toEqual([]);
    // Mutation: e2e dropped from needs, its red would not reach the check.
    expect(verdictNeedsAll(parse(text.replace("needs: [changes, unit, process-groups, gates, pr-guards, gates-2, ink-budget, quarantine-cap, check, hcloud, prepare-e2e, e2e, tauri]\n    if: ${{ always() && (github.event_name == 'pull_request'", "needs: [changes, unit, process-groups, gates, pr-guards, gates-2, ink-budget, quarantine-cap, check, hcloud, prepare-e2e, tauri]\n    if: ${{ always() && (github.event_name == 'pull_request'")))).toEqual(["e2e"]);
  });

  it("the verdict job cannot be softened: each mutation turns the check red", () => {
    const step = 'run: bun run scripts/ci-supersede.ts verdict --needs "$NEEDS" --event "${{ github.event_name }}"';
    const head = "if: ${{ always() && (github.event_name == 'pull_request' || github.event_name == 'merge_group') }}";
    expect(text).toContain(step);
    expect(text).toContain(head);
    expect(verdictHardened(text.replace(step, `${step} || true`))).toEqual(["step"]);
    expect(verdictHardened(text.replace(head, `${head}\n    continue-on-error: true`))).toEqual(["continue-on-error"]);
    expect(verdictHardened(text.replace(head, head.replace("always() && ", "")))).toEqual(["if"]);
  });

  it("the only event-tied reduction on a merge group is the macOS leg, decided by ci-changes", () => {
    // Exactly one `!= 'push'` is allowed: the macOS matrix leg, cut only when ci-changes says
    // the group touches nothing macOS-sensitive (fail-open). Any other one shrinks the queue run.
    const hits = text.match(/event_name != 'push'/g) ?? [];
    expect(hits).toHaveLength(1);
    expect(text).toMatch(/event_name != 'push' && needs\.changes\.outputs\.macos == 'false'/);
    // Mutation: a second event-tied reduction on another job turns this red.
    const mutated = text.replace("if: ${{ always() && github.event_name == 'push' }}", "if: ${{ github.event_name != 'push' }}");
    expect(mutated).not.toBe(text);
    expect((mutated.match(/event_name != 'push'/g) ?? []).length).toBe(2);
  });

  const allGreen = Object.fromEntries(BLOCKING.map((j) => [j, { result: "success" }]));
  const verdictExit = async (needs: Record<string, { result: string }>, event = "pull_request") => {
    const log = console.log;
    console.log = () => {};
    try {
      return await main(["verdict", "--needs", JSON.stringify(needs), "--event", event], async () => new Response("", { status: 500 }), quiet);
    } finally {
      console.log = log;
    }
  };

  it("verdict exits 1 on a failed or cancelled job, 0 when the rest is green or skipped by choice", async () => {
    expect(await verdictExit(allGreen)).toBe(0);
    const noGroups = { ...allGreen, changes: { result: "success", outputs: { process_groups: "false" } }, "process-groups": { result: "skipped" } };
    expect(await verdictExit({ ...noGroups, tauri: { result: "skipped" } })).toBe(0);
    // tauri is skipped by ci.yml only on a pull request: on a merge group a skipped tauri is red.
    expect(await verdictExit({ ...allGreen, tauri: { result: "skipped" } }, "merge_group")).toBe(1);
    // A skip is a choice only when `changes` made it: the same skip with the job due is a red.
    expect(await verdictExit(noGroups, "merge_group")).toBe(0);
    expect(await verdictExit({ ...allGreen, "process-groups": { result: "skipped" } }, "merge_group")).toBe(1);
    expect(await verdictExit({ ...allGreen, e2e: { result: "failure" } })).toBe(1);
    expect(await verdictExit({ ...allGreen, gates: { result: "cancelled" } })).toBe(1);
    expect(await verdictExit({ ...allGreen, changes: { result: "skipped" } })).toBe(1);
    expect(await verdictExit({})).toBe(1);
  });
});

describe("a commit marked after its tip already judged does not stay pending", () => {
  it(
    "the tip's run is over: the commit inherits at once",
    env(async () => {
      const gh = fakeGithub(chain(3));
      gh.runs.set(sha(3), { id: 3, status: "completed", conclusion: "failure", event: "push", head_branch: "main" });
      await main(["check", "--sha", sha(2), "--url", "u"], gh.fetcher, quiet);
      expect(gh.status(sha(2))?.state).toBe("failure");
    }),
  );

  it(
    "the tip's inherit job already started: waits for the run, then inherits",
    env(async () => {
      const gh = fakeGithub(chain(3));
      gh.runs.set(sha(3), { id: 3, status: "in_progress", conclusion: null, event: "push", head_branch: "main" });
      gh.jobs.set(3, [{ name: "inherited verdict", status: "in_progress" }]);
      const sleep = async () => {
        await main(["inherit", "--sha", sha(3), "--needs", JSON.stringify(fullGreen), "--url", "u"], gh.fetcher, quiet);
        gh.runs.set(sha(3), { id: 3, status: "completed", conclusion: "success", event: "push", head_branch: "main" });
      };
      await main(["check", "--sha", sha(2), "--url", "u"], gh.fetcher, sleep);
      expect(gh.status(sha(2))?.state).toBe("success");
      expect(gh.status(sha(2))?.description).toStartWith("untested");
    }),
  );

  it(
    "the tip's inherit job is still queued: the mark stays, the tip will carry it",
    env(async () => {
      const gh = fakeGithub(chain(3));
      gh.runs.set(sha(3), { id: 3, status: "in_progress", conclusion: null, event: "push", head_branch: "main" });
      gh.jobs.set(3, [{ name: "inherited verdict", status: "queued" }]);
      await main(["check", "--sha", sha(2), "--url", "u"], gh.fetcher, quiet);
      expect(gh.status(sha(2))?.state).toBe("pending");
    }),
  );

  it(
    "the tip was itself superseded and already judged: the verdict follows the chain",
    env(async () => {
      // 2 sees 4 as the tip; 4 was superseded by 5, whose run is over and green.
      const commits = chain(5);
      const gh = fakeGithub(commits.slice(1)); // main as 2 saw it: tip 4
      gh.statuses.set(sha(4), [{ context: "ci/superseded", state: "pending", description: `superseded by ${sha(5)}: its run carries this verdict` }]);
      gh.runs.set(sha(5), { id: 5, status: "completed", conclusion: "success", event: "push", head_branch: "main" });
      gh.statuses.set(sha(5), [{ context: VERDICT_CONTEXT, state: "success", description: "" }]);
      await main(["check", "--sha", sha(2), "--url", "u"], gh.fetcher, quiet);
      expect(gh.status(sha(2))?.state).toBe("success");
      expect(gh.status(sha(2))?.description).toContain(sha(5).slice(0, 9));
    }),
  );

  it(
    "one verdict per tip: a late mark gets what the inherit job gave its siblings, even when the run conclusion says otherwise",
    env(async () => {
      for (const [needs, conclusion, want] of [
        [proven, "success", "success"], // proven tip: green for both paths
        [{ ...fullGreen, growth: { result: "failure" } }, "success", "failure"], // a red job the run conclusion did not show
      ] as const) {
        const gh = fakeGithub(chain(4));
        await main(["check", "--sha", sha(3), "--url", "u"], gh.fetcher, quiet); // marked in time
        await main(["inherit", "--sha", sha(4), "--needs", JSON.stringify(needs), "--url", "u"], gh.fetcher, quiet);
        gh.runs.set(sha(4), { id: 4, status: "completed", conclusion, event: "push", head_branch: "main" });
        await main(["check", "--sha", sha(2), "--url", "u"], gh.fetcher, quiet); // marked late
        expect(gh.status(sha(3))?.state).toBe(want);
        expect(gh.status(sha(2))?.state).toBe(want);
      }
    }),
  );

  it(
    "a cancelled tip run is never green: the late mark stays pending",
    env(async () => {
      const gh = fakeGithub(chain(3));
      gh.runs.set(sha(3), { id: 3, status: "completed", conclusion: "cancelled", event: "push", head_branch: "main" });
      await main(["check", "--sha", sha(2), "--url", "u"], gh.fetcher, quiet);
      expect(gh.status(sha(2))?.state).toBe("pending");
    }),
  );
});

describe("main does not rerun what the merge queue judged (queue-proof)", () => {
  const S = "a".repeat(40);
  type Run = { id: number; event: string; head_sha: string };
  const api = (runs: Run[], jobs: Record<number, { name: string; conclusion: string | null }[]>, fail = false): Fetcher => async (url) => {
    const json = (body: unknown) => ({ ok: !fail, json: async () => body });
    let m: RegExpExecArray | null;
    if (url.includes("event=merge_group")) return json({ workflow_runs: runs });
    if ((m = /\/runs\/(\d+)\/jobs\?filter=all/.exec(url))) return json({ jobs: jobs[Number(m[1])] ?? [] });
    return { ok: false, json: async () => ({}) };
  };
  const green = { name: "verdict", conclusion: "success" };

  it("proven when the merge_group run on the same SHA has verdict green", async () => {
    expect(await queueProof("o/r", S, "t", api([{ id: 1, event: "merge_group", head_sha: S }], { 1: [{ name: "e2e (1)", conclusion: "success" }, green] }))).toBe(true);
  });

  it("not proven when an attempt had verdict red, even if another is green", async () => {
    expect(await queueProof("o/r", S, "t", api([{ id: 1, event: "merge_group", head_sha: S }], { 1: [{ name: "verdict", conclusion: "failure" }, green] }))).toBe(false);
  });

  it("not proven when the run is green but its verdict job is not", async () => {
    expect(await queueProof("o/r", S, "t", api([{ id: 1, event: "merge_group", head_sha: S }], { 1: [{ name: "verdict", conclusion: "cancelled" }] }))).toBe(false);
  });

  it("not proven when the merge_group run tested another SHA", async () => {
    expect(await queueProof("o/r", S, "t", api([{ id: 1, event: "merge_group", head_sha: "b".repeat(40) }], { 1: [green] }))).toBe(false);
  });

  it("not proven on an API error, and main prints proven=false", async () => {
    expect(await queueProof("o/r", S, "t", api([{ id: 1, event: "merge_group", head_sha: S }], { 1: [green] }, true))).toBe(false);
    const thrower: Fetcher = async () => {
      throw new Error("down");
    };
    const lines: string[] = [];
    const log = console.log;
    console.log = (l: string) => lines.push(l);
    const keep = { repo: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN };
    process.env.GITHUB_REPOSITORY = "o/r";
    process.env.GITHUB_TOKEN = "t";
    try {
      expect(await main(["queue-proof", "--sha", S], thrower, quiet)).toBe(0);
    } finally {
      console.log = log;
      process.env.GITHUB_REPOSITORY = keep.repo;
      process.env.GITHUB_TOKEN = keep.token;
    }
    expect(lines).toEqual(["proven=false"]);
  });

  it("a proven commit names the run that proved it, never one that did not", async () => {
    const runs = [7, 8].map((id) => ({ id, event: "merge_group", head_sha: S }));
    expect(await queueProofRun("o/r", S, "t", api(runs, { 7: [{ name: "verdict", conclusion: "cancelled" }], 8: [green] }))).toBe(8);
    expect(await queueProofRun("o/r", S, "t", api(runs, { 7: [green], 8: [{ name: "verdict", conclusion: "failure" }] }))).toBeNull();
  });

  it("ci.yml: the queue proof skips proof and supersede and counts as proven", () => {
    const t = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
    expect(t).toContain('ci-supersede.ts queue-proof --sha "$GITHUB_SHA"');
    for (const out of ["e2e", "tauri", "process_groups", "proven"]) expect(t).toContain(`\n      ${out}: \${{ (steps.queue.outputs.proven == 'true' || `);
    expect(t).toContain("queue_run: ${{ steps.queue.outputs.run }}");
    // The living doc of such a push reads both reports from the run that proved the commit.
    expect(t.split("run-id: ${{ needs.changes.outputs.queue_run || github.run_id }}").length - 1).toBe(2);
    const step = (name: string) => t.slice(t.indexOf(`id: ${name}\n`), t.indexOf("run:", t.indexOf(`id: ${name}\n`)));
    for (const id of ["proof", "supersede", "scope"]) expect(step(id)).toContain("steps.queue.outputs.proven != 'true'");
  });
});
