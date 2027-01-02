/**
 * The GitHub part of the landing crate against what the Bun code it translates
 * did with the same scripted GitHub, cards and git repositories: recorded in
 * `github.cases.json`, long answers as digests. The commits are dated and the
 * hour is Rome's, as when recorded. The file runs whole: the cases are taken in
 * order.
 *
 *   cargo build --manifest-path native/server-landing/Cargo.toml --bin driver_github
 *   bun test ./native/server-landing/parity/github.test.ts
 *
 * No case reaches the real GitHub: `gh` is a script, `origin` a local folder.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordedCases } from "../../recorded";
import { digest } from "./digest";
import { dice, sorted, startDriver, type Json } from "./github-driver";
import { gitEnv } from "../../../tests/setup/bun-test-preload";

// Thousands of cases per test, each a round trip to the driver: five seconds are not enough.
setDefaultTimeout(300_000);

let driver: ReturnType<typeof startDriver>;
const root = mkdtempSync(join(tmpdir(), "landing-github-parity-"));
const cases = recordedCases(import.meta.path, { root });
/** What Bun answered at this point of the run: the same labels are replayed in order. */
const ref = <T = any>(label: string): T => cases.take<T>(label);
// The hour a person reads is local, and the commits the driver makes are dated: both are the recorded ones.
process.env.TZ = "Europe/Rome";
process.env.GIT_AUTHOR_DATE = process.env.GIT_COMMITTER_DATE = "2026-01-01T00:00:00Z";
beforeAll(() => { driver = startDriver(); });
afterAll(() => { driver.stop(); rmSync(root, { recursive: true, force: true }); });

/** Both answers without the fields JSON drops. */
const plain = (v: Json): Json => JSON.parse(JSON.stringify(v ?? null));
const ok = (value: Json) => ({ ok: true, value });
const err = (error: string) => ({ ok: false, error });
const H = "a1".repeat(20), O = "b2".repeat(20), B = "c3".repeat(20), M = "d4".repeat(20);

const STEPS = ["Set up job", "Setup Node", "Set up node 22", "setup-bun extra", "Run actions/setup-node@v4", "run actions/checkout@v4", "Post Run", "Checkout repo", "Run tests", "check:demo",
  "Every shard green", "Unit + integration tests", "Gates (fast)", "Red when a blocking job failed: x", "node.js", "set up node.js cache", "Complete job", "", "Setup\u00a0Node"];
const JOBS = ["unit", "check", "verdict", "inherited verdict", "gates", "e2e (1)", "shard-2"];
const CONCLUSIONS = ["success", "failure", "cancelled", "timed_out", "skipped", "neutral", null, "action_required"];
function jobs(d: ReturnType<typeof dice>, max = 5): Json[] {
  return d.many(max, () => ({
    id: d.below(900) + 1, name: d.one(JOBS), status: d.chance(0.9) ? "completed" : "in_progress", conclusion: d.one(CONCLUSIONS),
    ...(d.chance(0.7) ? { html_url: `https://j/${d.below(9)}` } : {}),
    ...(d.chance(0.8) ? { steps: d.many(3, () => ({ name: d.one(STEPS), status: d.chance(0.9) ? "completed" : "in_progress", conclusion: d.one(CONCLUSIONS) })) } : {}),
  }));
}
const FILES = ["tests/e2e/a.spec.ts", "server/b.test.ts", "scripts/c.test.mts", "client/src/d.tsx", "docs/e.md", "scripts/f.ts", ".github/ci-queue-changes.txt", "server/g.ts"];
function log(d: ReturnType<typeof dice>): string {
  const stamp = () => d.one(["", "2026-12-22T10:00:00.123Z ", "job\tstep\t2026-12-22T10:00:00.1Z ", "\uFEFF2026-12-22T10:00:00Z "]);
  const body = () => {
    const f = d.one(FILES), p = d.one(["", "", "[p1] ", "[p2] "]);
    return p + d.one([`  ${d.below(3)} failed`, "  2 flaky", "  5 passed (3s)", `    [chrome] › ${f}:3:5 › falls › deep ─────`, `    [web-kit] › ${f}:3:5 › other  `,
      ` ✗ ${f} › slow one `, `  ✘ 1 [chrome] › ${f}:1:1 › retried (2s)`, "plain text", "", `(fail) adds [1ms]`, `  at ${f}:12:3`, "no", "  1 did not run"]);
  };
  return Array.from({ length: d.below(14) }, () => stamp() + body()).join(d.one(["\n", "\n", "\r\n"]));
}

test("the sentences are the same", async () => {
  expect(await driver.ask({ op: "words" })).toEqual(ref("words"));
});

test("whose red a merge group is, and the report on the card", async () => {
  const d = dice(1);
  for (let i = 0; i < 1500; i++) {
    const js = jobs(d), tail = d.one([null, "", "line 1\nline 2"]);
    expect(digest({ js, ...(await driver.ask({ op: "group", jobs: js, log: tail })) })).toBe(ref("group"));
  }
});

test("whose red an ejection is, with and without the facts of a flake", async () => {
  const d = dice(2);
  for (let i = 0; i < 2000; i++) {
    const js = jobs(d);
    const flake = d.chance(0.4) ? null : { failedTests: d.many(2, () => d.one(FILES)), touched: d.many(2, () => d.one(FILES)), greenOnPr: d.chance(0.7), earlierRed: d.chance(0.3) };
    expect(digest({ js, v: await driver.ask({ op: "ejected", jobs: js, flake }) })).toBe(ref("ejected"));
  }
  for (const name of [...STEPS, "Post", "post x", "CHECKOUT", "Setup-Go", "run actions/cache@v4", "run actions/cached", "nodexjs", "set up nodejs", "set up node\nx"]) {
    expect([name, await driver.ask({ op: "setup", name })]).toEqual([name, ref("setup step")]);
  }
});

test("what the logs name, and their end", async () => {
  const d = dice(3);
  for (let i = 0; i < 1500; i++) {
    const text = log(d);
    expect(digest({ text, v: await driver.ask({ op: "logs", log: text }) })).toBe(ref("logs"));
    expect(digest(await driver.ask({ op: "logTail", log: text }))).toBe(ref("log tail"));
  }
  const long = Array.from({ length: 80 }, (_, i) => `2026-12-22T10:00:00Z ${"è😀x".repeat(30)}${i}`).join("\n");
  expect(await driver.ask({ op: "logTail", log: long })).toBe(ref("long log tail"));
});

describe("the questions the land asks GitHub about the queue", () => {
  const RUNS = (page: number) => `gh api repos/o/r/actions/runs?event=merge_group&per_page=100&page=${page}`;
  type Answered = { state?: Json; requeue?: Json; enqueue?: Json; runs?: Json[]; jobs?: Json; log?: string; on?: Json };
  const print = (v: Json) => ({ code: 0, out: typeof v === "string" ? v : JSON.stringify(v), err: "" });
  /** The script of one world: every answer keyed by the start of its command, the commands themselves compared through the calls. */
  const answerTo = (answers: Answered, line: string) => {
    const page = /page=(\d+)$/.exec(line)?.[1];
    return line.includes("actions/runs?") ? (answers.runs?.[Number(page) - 1] !== undefined ? print(answers.runs[Number(page) - 1]) : { code: 1, out: "", err: "HTTP 502" })
      : line.includes("/logs") ? print(answers.log ?? "") : line.includes("/jobs?") ? print(answers.jobs ?? { jobs: [] })
      : line.includes("mutation(") ? print(answers.enqueue ?? "") : line.includes("pullRequest(number") ? print(answers.requeue ?? "") : print(answers.state ?? "");
  };
  test("every shape of the answers", async () => {
    const d = dice(4);
    const event = () => ({ __typename: d.one(["AddedToMergeQueueEvent", "RemovedFromMergeQueueEvent", "RemovedFromMergeQueueEvent", "HeadRefForcePushedEvent", "PullRequestCommit"]) });
    const branch = (n: number) => `gh-readonly-queue/main/pr-${n}-${d.one([H, O])}`;
    const worlds: Answered[] = [];
    for (let i = 0; i < 800; i++) {
      const node = {
        number: 7, state: d.one(["OPEN", "MERGED", "CLOSED"]), baseRefName: d.one(["main", "dev", "", undefined]), headRefOid: d.one([H, undefined, null]), mergeCommit: d.one([null, { oid: M }]),
        autoMergeRequest: d.one([null, { enabledAt: "x" }]), mergeQueueEntry: d.one([null, null, { state: "QUEUED" }]), timelineItems: d.one([undefined, { nodes: d.many(5, event) }]),
      };
      const state = d.one<Json>([{ data: { repository: { defaultBranchRef: d.one([{ name: "main" }, null]), pullRequests: { nodes: d.chance(0.9) ? [node] : [] } } } }, { data: { repository: null } }, {}, ""]);
      const context = () => d.chance(0.5)
        ? { __typename: "CheckRun", name: d.one(["gates", "e2e"]), status: d.one(["COMPLETED", "IN_PROGRESS"]), conclusion: d.one(["SUCCESS", "FAILURE", "CANCELLED", "SKIPPED", null]), isRequired: d.chance(0.6) }
        : { __typename: "StatusContext", context: "ci/x", state: d.one(["SUCCESS", "FAILURE", "ERROR", "PENDING"]), isRequired: d.chance(0.6) };
      const requeue = d.one<Json>([{ data: { repository: { pullRequest: { id: d.one(["PR_7", "PR_7", undefined]), headRefOid: d.one([H, undefined]), mergeable: d.one(["MERGEABLE", "CONFLICTING", undefined]),
        commits: d.one([undefined, { nodes: [{ commit: { statusCheckRollup: d.one([null, { contexts: { nodes: d.many(4, context) } }]) } }] }]) } } } }, { data: { repository: { pullRequest: null } } }]);
      const enqueue = d.one<Json>([{ data: { enqueuePullRequest: { mergeQueueEntry: { state: "QUEUED" } } } }, { data: { enqueuePullRequest: null } }, { errors: [{ message: "no" }, { message: "never" }], data: null }, ""]);
      const run = () => ({ id: d.below(50), head_branch: d.one([branch(7), branch(7), branch(71), null, `x/pr-7-${H.slice(1)}`]), head_sha: d.one([H, O]), status: d.one(["completed", "completed", "queued"]), conclusion: d.one(CONCLUSIONS), html_url: `r${d.below(9)}` });
      const full = () => ({ workflow_runs: Array.from({ length: 100 }, () => ({ ...run(), head_branch: branch(9) })) });
      const runs = d.one<Json>([[{ workflow_runs: d.many(5, run) }], [full(), { workflow_runs: d.many(4, run) }], [full()], [{ total_count: 0 }], [full(), full(), full(), full(), full(), full()]]);
      worlds.push({ state, requeue, enqueue, runs, jobs: { jobs: jobs(d, 3) }, log: log(d) });
    }
    // The commands name the repository, the branch and the pages, never a world's answers: one list serves all.
    const lines = ref<string[]>("queue commands");
    for (const answers of worlds) {
      const got = await driver.ask({ op: "queuePort", script: Object.fromEntries(lines.map((line) => [line, answerTo(answers, line)])) });
      expect(digest({ answers: got.answers.slice(1), calls: got.calls.slice(1) })).toBe(ref("queue port"));
    }
  });

  test("is the queue on: a real process, with a fake gh first on PATH", async () => {
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    const line = "gh api graphql -f query=query($o:String!,$n:String!){repository(owner:$o,name:$n){mergeQueue(branch:\"main\"){url}}} -f o=o -f n=r";
    const path = process.env.PATH;
    try {
      process.env.PATH = `${bin}:${path}`;
      for (const [out, code] of [['{"data":{"repository":{"mergeQueue":{"url":"u"}}}}', 0], ['{"data":{"repository":{"mergeQueue":null}}}', 0], ['{"data":{"repository":null}}', 0], ["<html>", 0], ["", 1]] as const) {
        writeFileSync(join(bin, "gh"), `#!/bin/sh\nprintf '%s' '${out}'\nexit ${code}\n`);
        chmodSync(join(bin, "gh"), 0o755);
        const got = await driver.ask({ op: "queuePort", script: { [line]: { code, out, err: "" } } });
        expect([out, got.answers[0], got.calls[0]]).toEqual([out, ref("queue on"), line]);
      }
    } finally { process.env.PATH = path; }
  });

  test("the cached, persisted and fresh answers", async () => {
    const d = dice(5);
    for (let i = 0; i < 600; i++) {
      let now = 0;
      const file = d.one<Json>([null, { repos: { "o/r": { on: true, at: 5 } } }, { repos: { "o/r": { on: false, at: 5 }, "x/y": { on: true, at: 1 }, bad: { on: "yes" } } }, {}]);
      const answers = Array.from({ length: 8 }, () => d.one([true, false, null, null]));
      const steps = Array.from({ length: 7 }, () => { now += d.one([0, 299_999, 300_000, 600_000, 600_001, -400_000]); return [now, d.chance(0.5)] as const; });
      expect(digest({ steps, ...(await driver.ask({ op: "queueModes", file, steps, script: { answers } })) })).toBe(ref("queue modes"));
    }
  });
});

test("an ejection, from GitHub's answers to the decision", async () => {
  const d = dice(6);
  const seen = new Set<string>();
  for (let i = 0; i < 2500; i++) {
    const json = (v: Json) => (d.chance(0.05) ? { code: 1, out: "", err: "HTTP 502" } : { code: 0, out: JSON.stringify(v), err: "" });
    const js = jobs(d, 3).map((j, n) => ({ ...j, id: n + 1 }));
    const run = () => ({ id: d.below(3) + 1, html_url: "https://run", head_branch: d.one([`gh-readonly-queue/main/pr-7-${H}`, `gh-readonly-queue/main/pr-7-${H}`, `gh-readonly-queue/main/pr-70-${H}`, null]), created_at: `2026-12-2${d.below(4)}T10:00:00Z` });
    const full = { workflow_runs: Array.from({ length: 100 }, () => ({ ...run(), head_branch: `gh-readonly-queue/main/pr-9-${H}` })) };
    const script: Json = {
      "gh api repos/o/r/actions/runs?event=merge_group&per_page=100&page=1": json(d.chance(0.2) ? full : { workflow_runs: [run(), ...d.many(3, run)] }),
      "gh api repos/o/r/actions/runs?event=merge_group&per_page=100&page=2": json({ workflow_runs: d.many(3, run) }),
      "gh api repos/o/r/pulls/7/files?per_page=100 --paginate --jq .[] | .filename, (.previous_filename // empty)": { code: d.chance(0.9) ? 0 : 1, out: `${d.many(3, () => d.one(FILES)).join("\n")}\n`, err: "" },
      [`gh api repos/o/r/commits/${H}/check-runs?per_page=100`]: json({ total_count: d.one([1, 2, 200]), check_runs: d.many(3, () => ({ status: d.chance(0.9) ? "completed" : "queued", conclusion: d.one(["success", "success", "success", "failure", "skipped"]) })) }),
      enqueue: [d.one([ok("enqueued"), ok("enqueued"), err("GitHub says no")])],
    };
    for (const id of [1, 2, 3]) {
      script[`gh api repos/o/r/actions/runs/${id}/jobs?per_page=100`] = json({ jobs: js });
      script[`gh run view --job ${id} --log-failed -R o/r`] = { code: d.chance(0.9) ? 0 : 1, out: d.one([" ✗ tests/e2e/a.spec.ts › slow\n", log(d)]), err: "" };
    }
    const input = { op: "ejection", script, head: H, ejectedAt: d.one([null, "2026-12-22T00:00:00Z", "2026-12-24T00:00:00Z", "never"]), earlierRed: d.one([null, true, false, false]), later: d.chance(0.5) };
    const got = await driver.ask(input);
    const ejected = ref("ejection");
    expect([digest({ script, d: got.decision }), digest(sorted(got.calls))]).toEqual(ejected);
    seen.add(`${got.decision.code}${"note" in got.decision ? " note" : ""}`);
  }
  expect([...seen].sort()).toEqual(["merge-queue-ejected-red", "pull-request-waiting-ci", "pull-request-waiting-ci note"]);
});

/** What GitHub says about the branch of an approval. */
function approvalWorld(d: ReturnType<typeof dice>): Json {
  const json = (v: Json) => (d.chance(0.03) ? { code: 1, out: "", err: "HTTP 502" } : { code: 0, out: JSON.stringify(v), err: "" });
  const at = "2026-12-20T00:00:00Z";
  const run = () => ({ id: d.below(3) + 1, html_url: `https://run/${d.below(4)}`, head_sha: d.one([M, O]), head_branch: d.one([H, H, O].map((s) => `gh-readonly-queue/main/pr-7-${s}`).concat(`gh-readonly-queue/main/pr-77-${H}`)), status: "completed", conclusion: d.one(["success", "failure", "failure"]) });
  const file = () => ({ filename: d.one(FILES), status: d.one(["modified", "renamed"]), sha: d.one(["s1", "s2"]), ...(d.chance(0.2) ? { previous_filename: d.one(FILES) } : {}), ...(d.chance(0.8) ? { patch: d.one(["@@ -1 +1 @@\n-a\n+b", "@@ -9 +9 @@ ctx\n-a\n+b", "@@ -1 +1 @@\n-a\n+c"]) } : {}) });
  const files = d.many(3, file);
  const same = d.chance(0.6);
  const filler = Array.from({ length: 100 }, () => ({ ...run(), head_branch: `gh-readonly-queue/main/pr-9-${H}` }));
  const created = encodeURIComponent(`>=${at}`);
  const runs = (p: number) => `gh api repos/o/r/actions/runs?event=merge_group&created=${created}&per_page=100&page=${p}`;
  const straddle = [...filler.slice(0, 98), run(), run()];
  const own = { id: 1, name: "e2e (1)", status: "completed", conclusion: "failure", steps: [{ name: "Run tests", status: "completed", conclusion: "failure" }] };
  const out: Json = {
    "gh api repos/o/r/pulls?state=open&head=o%3Atopics%2Fa&per_page=1": json(d.chance(0.95) ? [{ number: 7, created_at: at, base: { ref: "main" }, head: { sha: H } }] : []),
    [`gh api repos/o/r/compare/abc...${H}`]: json({ status: d.one(["ahead", "identical", "diverged"]) }),
    [`gh api repos/o/r/compare/main...${H}`]: json({ files: same ? [...files].reverse() : d.many(3, file) }),
    [`gh api repos/o/r/commits/${H}/check-runs?per_page=100`]: json({ check_runs: d.many(3, () => ({ name: d.one(["e2e", "e2e (1)", "e2ex", "gates"]), conclusion: d.one(["skipped", "skipped", "success"]) })) }),
    "gh api repos/o/r/pulls/7/files?per_page=100 --paginate --jq .[] | .filename, (.previous_filename // empty)": { code: 0, out: d.many(3, () => d.one(FILES)).join("\n"), err: "" },
    [runs(1)]: json({ workflow_runs: d.chance(0.25) ? straddle : d.many(4, run) }),
    [runs(2)]: json({ workflow_runs: d.many(4, run) }),
  };
  for (const base of [H, O]) for (const head of [M, O]) out[`gh api repos/o/r/compare/${base}...${head}`] = json({ files: d.chance(0.02) ? Array.from({ length: 300 }, file) : files });
  for (const id of [1, 2, 3]) out[`gh api repos/o/r/actions/runs/${id}/jobs?per_page=100`] = json({ jobs: d.chance(0.6) ? [own, ...jobs(d, 2)] : jobs(d) });
  for (let id = 1; id < 900; id++) if (id < 4 || d.chance(0.3)) out[`gh run view --job ${id} --log-failed -R o/r`] = { code: 0, out: log(d), err: "" };
  return out;
}

test("what the queue already knows about the card being approved", async () => {
  const d = dice(7);
  let red = 0, skipped = 0;
  for (let i = 0; i < 1500; i++) {
    const script = approvalWorld(d), commit = d.one([null, H, H.slice(0, 9), "abc"]);
    const got = await driver.ask({ op: "approval", script, commit });
    // Both compares are asked together by Bun; Rust stops at the first unreadable one.
    const without = (calls: string[]) => calls.filter((c) => !c.includes("/compare/main..."));
    expect([digest({ i, f: got.facts }), digest(without(sorted(got.calls)))]).toEqual(ref("approval facts"));
    red += Number(!!got.facts.red); skipped += Number(got.facts.e2eSkippedPr !== null);
  }
  expect(red).toBeGreaterThan(50);
  expect(skipped).toBeGreaterThan(50);
});

test("the approval's gate and the land's, on the same card", async () => {
  const d = dice(8);
  let refused = 0, overridden = 0;
  for (let i = 0; i < 700; i++) {
    const script = approvalWorld(d);
    const card = d.one<Json>([null, { id: "t", deliveryBranch: null }, { id: "t", deliveryBranch: "topics/a", landingState: "landed", witnessed: d.chance(0.5) }, ...Array(6).fill({ id: "t", deliveryBranch: "topics/a", deliveryCommit: d.one([null, " ", ` ${H} `]) })]);
    const world = { cards: { t: card }, repoPath: d.one([null, "/r", "/r", "/r", "/r", "/r"]), commentFails: d.chance(0.2) };
    const force = d.chance(0.5), checksRed = d.chance(0.3);
    const got = await driver.ask({ op: "approvalGate", script, world, force, checksRed });
    expect(digest({ i, ...got, calls: sorted(got.calls) })).toBe(ref("approval gate"));
    refused += Number(!!got.refusal); overridden += Number(got.forced);
  }
  expect(refused).toBeGreaterThan(20);
  expect(overridden).toBeGreaterThan(20);
});

test("the land through GitHub: 6000 worlds, same answer and same calls in the same order", async () => {
  const d = dice(9);
  const seen = new Map<string, number>();
  for (let i = 0; i < 6000; i++) {
    const maybe = (v: () => Json, p = 0.06) => (d.chance(p) ? err(d.one(["HTTP 502", "gh pr list exited 127: spawn gh ENOENT", "please run: gh auth login", "killed after 60 s"])) : ok(v()));
    const status = () => ({ isDraft: d.chance(0.3), merged: d.chance(0.15), mergeCommit: d.one([M, M, M, null]), checksPending: d.chance(0.12), checksGreen: d.chance(0.8) });
    const script = {
      mode: d.one(["on", "on", "on", "off", "off", "unknown"]),
      repo: [maybe(() => "o/r", 0.02)],
      openPullRequest: [maybe(() => d.one([null, ...Array(6).fill({ number: 7, url: "u", headRefOid: d.one([H, H, H, H, O, undefined]), baseRefOid: d.one([B, B, B, B, O, undefined]) })]))],
      pullRequestState: Array.from({ length: d.below(12) + 1 }, () => maybe(status, 0.03)),
      mainIsBehindOrigin: [maybe(() => ({ behind: d.chance(0.9), originMain: B }))],
      markReady: [maybe(() => "ready")], enableAutoMerge: [maybe(() => "enabled")], disableAutoMerge: [maybe(() => "disabled", 0.3)],
      fastForwardMain: [maybe(() => null)], fetchMerged: [maybe(() => null)], firstParent: [d.one([B, B, O, null])],
      queueState: [maybe(() => d.one([null, ...Array(7).fill({ number: 9, state: d.one(["OPEN", "OPEN", "OPEN", "MERGED", "CLOSED"]), mergeCommit: d.one([M, M, null]), headRefOid: d.one([H, H, H, O, null]), armed: d.chance(0.2), dequeued: d.chance(0.6), dequeues: d.one([0, 1, 1, 1, 2, 3]), intoDefault: true })]))],
      requeueState: [maybe(() => ({ id: "PR_9", headRefOid: d.one([H, H, H, H, O, null]), mergeable: d.one(["MERGEABLE", "MERGEABLE", "MERGEABLE", "MERGEABLE", "UNKNOWN", "CONFLICTING", "ODD"]), requiredRed: d.one([[], [], [], [], ["a", "b", "c", "d", "e", "f"]]) }))],
      mergeGroupRun: [maybe(() => d.one([null, { url: "https://run", sha: O, jobs: jobs(d, 3) }, { url: "https://run", sha: O, jobs: jobs(d, 3) }]))],
      jobLogTail: [maybe(() => d.one(["", "the end of the log"]))], enqueuePullRequest: [maybe(() => "enqueued")],
      push: [maybe(() => d.one(["pushed", "pushed", "pushed", "non-fast-forward"]))], remoteHead: [maybe(() => d.one([null, O]))], contains: [maybe(() => d.chance(0.4)), maybe(() => d.chance(0.4))],
      draftPullRequest: [maybe(() => 11)],
    };
    const got = await driver.ask({ op: "land", script, cwd: "/w", head: H, realGit: false });
    expect(digest({ script, ...got })).toBe(ref("land"));
    const result = got.result;
    const kind = result.status + ("requeued" in result ? " again" : "") + ("ownRed" in result && result.ownRed ? " own" : "") + ("conflict" in result && result.conflict ? " conflict" : "") + ("baseMoved" in result ? " moved" : "");
    seen.set(kind, (seen.get(kind) ?? 0) + 1);
  }
  expect([...seen.keys()].sort()).toEqual(["base-differs", "ci-not-green", "failed", "failed conflict", "failed own", "head-differs", "main-ahead", "merged", "merged moved", "no-pr", "queue-unknown", "queued", "queued again", "waiting-ci"]);
});

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" };
function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: GIT_ENV });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
}
function commit(cwd: string, file: string, text = file): string {
  writeFileSync(join(cwd, file), text);
  git(cwd, "add", "."); git(cwd, "commit", "-qm", file);
  return git(cwd, "rev-parse", "HEAD");
}
/** An origin and a checkout on main, one commit pushed. */
function repoPair(dir: string): { origin: string; repo: string } {
  mkdirSync(dir, { recursive: true });
  const origin = join(dir, "origin.git"), repo = join(dir, "repo");
  git(dir, "init", "-q", "--bare", "-b", "main", origin); git(dir, "clone", "-q", origin, repo);
  git(repo, "checkout", "-q", "-B", "main"); commit(repo, "a.txt"); git(repo, "push", "-q", "origin", "main");
  return { origin, repo };
}

/** What git advises under a refused merge is worded differently from one version to the next. */
const hinted = (answer: unknown) => JSON.parse(JSON.stringify(answer).replaceAll("hint: \\n", "hint:\\n").replaceAll("git config set advice.", "git config advice."));

test("the land on real repositories: fast forward, local main ahead, no origin, a merge that is not ahead", async () => {
  for (const [name, spoil] of [["behind", () => {}], ["ahead", (r: string) => { commit(r, "local.txt"); }], ["offline", (r: string) => { git(r, "remote", "set-url", "origin", "/nowhere"); }], ["merged", (r: string) => { commit(r, "fork.txt"); }]] as Array<[string, (r: string) => void]>) {
    const run = async () => {
      const { repo } = repoPair(join(root, `land-${name}`));
      const base = git(repo, "rev-parse", "HEAD");
      git(repo, "checkout", "-qb", "topics/card");
      const head = commit(repo, "card.txt");
      git(repo, "checkout", "-q", "main"); git(repo, "merge", "-q", "--no-ff", "-m", "merge task", "topics/card");
      const merge = git(repo, "rev-parse", "HEAD");
      const already = name === "merged";
      // GitHub merged it: origin has it, local main does not.
      git(repo, "push", "-q", "origin", "main"); git(repo, "reset", "-q", "--hard", base);
      if (name !== "ahead") git(repo, "push", "-q", "-f", "origin", `${already ? merge : base}:main`);
      spoil(repo);
      const originMain = name === "ahead" ? merge : base;
      const s = { mode: "off", repo: [ok("o/r")], openPullRequest: [ok({ number: 7, headRefOid: head, baseRefOid: originMain })], enableAutoMerge: [ok("enabled")], disableAutoMerge: [ok("disabled")],
        pullRequestState: already ? [ok({ isDraft: false, merged: true, mergeCommit: merge, checksPending: false, checksGreen: true })]
          : [ok({ isDraft: false, merged: false, mergeCommit: null, checksPending: false, checksGreen: true }), ok({ isDraft: false, merged: true, mergeCommit: base, checksPending: false, checksGreen: true })] };
      const answer = await driver.ask({ op: "land", script: s, cwd: repo, head, realGit: true });
      return { ...answer, main: git(repo, "log", "--format=%s", "main") };
    };
    expect(hinted({ name, ...(await run()) })).toEqual(hinted({ name, ...ref(`real land ${name}`) }));
  }
});

test("the approve's guard on the facts of the card", async () => {
  const d = dice(10);
  const seen = new Set<string>();
  for (let i = 0; i < 1500; i++) {
    const threeWay = () => d.one([true, false, null]);
    const name = () => d.one(["topics/a", " topics/a ", "topics/b", "topics/c", "", null]);
    const make = () => ({ projectId: "p", deliveryBranch: name(), deliveryCommit: d.one([H, ` ${H}`, " ", "", null]), priorBranch: name(), pastDeliveryBranches: d.one([null, d.many(3, name)]), priorCommit: d.one([null, O]) });
    const card = make(), captured = d.chance(0.8) ? make() : null;
    const script = { delivery: [d.chance(0.9) ? ok({ branchOnOrigin: threeWay(), commitInBranch: threeWay(), commitInMain: threeWay() }) : err("git")], priorWork: [d.one([ok(null), ok("il ramo X"), err("git")])] };
    const got = await driver.ask({ op: "guard", card, captured, script });
    expect(digest({ card, ...got })).toBe(ref("guard"));
    seen.add(got.refusal?.code ?? "through");
  }
  expect([...seen].sort()).toEqual(["delivery_commit_missing", "delivery_missing", "through"]);
});

test("the guard's probes on a real origin: every branch with every commit", async () => {
  const { origin, repo } = repoPair(join(root, "probes"));
  const on = (branch: string, file: string) => { git(repo, "checkout", "-qb", branch, "main"); return commit(repo, file); };
  const commits: Record<string, string> = { main: git(repo, "rev-parse", "main"), pushed: on("topics/pushed", "b.txt") };
  git(repo, "push", "-q", "origin", "topics/pushed");
  commits.elsewhere = on("topics/elsewhere", "c.txt");
  commits.burly = on("topics/burly", "burly.txt"); git(repo, "push", "-q", "origin", `${commits.burly}:refs/pull/4203/head`);
  commits.squashed = on("topics/squashed", "squashed.txt"); git(repo, "push", "-q", "origin", "topics/squashed");
  git(repo, "checkout", "-q", "main"); git(repo, "branch", "-qD", "topics/burly");
  commit(repo, "squashed.txt"); git(repo, "push", "-q", "origin", "main");
  git(repo, "remote", "set-url", "origin", "https://github.com/acme/sandbox.git"); git(repo, "config", `url.${origin}.insteadOf`, "https://github.com/acme/sandbox.git");
  Object.assign(commits, { unknown: "e".repeat(40), short: commits.burly.slice(0, 8), odd: "HEAD~1" });
  const pull = (sha: string, merged: boolean, state = "closed") => [{ number: 4203, state, merged, headSha: sha }];
  const worlds: Json[] = [{}, { "topics/burly": pull(commits.burly, false) }, { "topics/burly": pull(commits.burly, false, "open"), "topics/pushed": pull(commits.pushed, true) }, { "topics/pushed": null, "topics/x": pull("nothex", false) }];
  const places = new Set<string | null>();
  for (const pulls of worlds) for (const branch of ["topics/pushed", "topics/elsewhere", "topics/x", "topics/burly", "--upload-pack=x"]) for (const sha of Object.values(commits)) {
    for (const earlierBranches of [[], ["topics/burly", "topics/pushed"], ["topics/squashed", "--x"]]) {
      const query = { deliveryBranch: branch, earlierBranches, priorCommit: sha };
      const got = await driver.ask({ op: "probes", repo, branch, commit: sha, query, pulls });
      expect(digest({ query, ...got })).toBe(ref("probes"));
      places.add(got.place ? got.place.replace(/\d+|`.*?`|[0-9a-f]{12}/g, "") : null);
    }
  }
  expect(places.size).toBeGreaterThan(4);
}, 300_000);

test("a delivery on the same red", async () => {
  const d = dice(11);
  let refused = 0;
  for (let i = 0; i < 1500; i++) {
    const rows = d.many(3, () => ({ ok: d.chance(0.2), ciEvidence: d.chance(0.8), tail: d.one([null, log(d), "(fail) a > b\r\n  at ./server/x.ts:3\n node_modules/y.ts:1 a.jsonx b.json", "(fail) c"]) }));
    const commits = d.one([null, [], [{ files: d.many(2, () => d.one([...FILES, "x.ts", "pkg/server/x.ts"])) }]]);
    const card = d.one<Json>([null, { id: "t", checksState: d.one(["fail", "fail", "fail", "pass"]), checksCommit: d.one([H, H, O, null]) }]);
    const runs = rows.map((r) => ({ ok: r.ok, cmd: r.ciEvidence ? "github-ci:e2e" : "bun test", tail: r.tail })) as Json[];
    const sha = d.one([null, O, O, O]);
    // The measured rows are on the card for both: Rust leaves them on the debt it returns.
    const got = await driver.ask({ op: "sameRed", rows, commits, commit: sha, script: { cards: { t: card && { ...card, checks: runs } } } });
    expect(digest({ rows, ...got })).toBe(ref("same red"));
    refused += Number(!!got.gated);
  }
  expect(refused).toBeGreaterThan(20);
});

test("a wait after a failed land, the stalls, the bar and the hour", async () => {
  const d = dice(12);
  for (let i = 0; i < 1500; i++) {
    const comments = d.many(5, () => ({ author: d.one(["system", "agent:x", null]), kind: d.one(["status", "service", null]), content: d.one(["Land NON riuscito: x", "Land accodato", "in_progress → review", "todo ->review", "review → todo", "→ reviewed", null]) }));
    const reason = d.one(["waiting for the MERGE", "aspetto la coda", "codabar", "mergiato", "submerge", "Landing", "the land.", "queue", "deploy", "encoda"]);
    expect(await driver.ask({ op: "wait", comments, reason }), JSON.stringify([comments, reason])).toBe(ref("wait"));
    const maxRounds = d.one([null, 1, 3]), maxMs = d.one([null, 0, 500]);
    let now = 0;
    const rounds = Array.from({ length: 8 }, () => [d.one(["a", "b"]), d.chance(0.8), (now += d.below(300))]);
    expect(digest({ rounds, maxRounds, maxMs, v: await driver.ask({ op: "stall", rounds, maxRounds, maxMs }) })).toBe(ref("stall"));
    const card = { humanAsk: d.one([null, " ", "?"]), deliveryBranch: d.one([null, "", "b"]) };
    expect(await driver.ask({ op: "bar", card })).toBe(ref("bar"));
    const ms = d.below(2_000_000_000) * 1000;
    expect(await driver.ask({ op: "clock", ms })).toBe(ref("clock"));
  }
  const why = "perché 😀 ".repeat(40);
  expect(await driver.ask({ op: "hand", why, script: {} })).toEqual(ref("hand"));
});

test("the last look before the merge", async () => {
  const { repo } = repoPair(join(root, "look"));
  const pinned = git(repo, "rev-parse", "HEAD");
  for (const branch of ["main", "nowhere"]) for (const sha of [pinned, O]) for (const wanted of [null, ok(null), ok(""), ok("archived"), err("db is locked")] as Json[]) {
    expect(await driver.ask({ op: "lastLook", repo, branch, pinned: sha, wanted })).toEqual(ref("last look"));
  }
});

test("a person's ok in a chat", async () => {
  const d = dice(13);
  const seen = new Set<string>();
  for (let i = 0; i < 1000; i++) {
    const id = "0123456789abcdef";
    const card = { id, projectId: d.one(["p", "p", "p", "q"]), text: "a card", status: d.one(["review", "review", "review", "todo"]), parentTaskId: d.one([null, null, null, "x"]), landingState: d.one([null, null, "unlanded", "landed"]), archived: d.one([false, false, false, true]) };
    const script = { cards: d.chance(0.9) ? { [id]: card } : {}, board: d.one([null, "p", "p", "p", "p"]) };
    const reference = d.one([id, id.slice(0, 8), id.slice(0, 5)]), red = d.one([null, null, "red checks", ""]);
    const got = await driver.ask({ op: "personOk", reference, red, script });
    expect(digest({ script, ...got })).toBe(ref("person ok"));
    seen.add(got.approved.outcome);
  }
  expect([...seen].sort()).toEqual(["held", "landing", "not_found", "not_in_review", "other_project"]);
});

test("the bar of a node delivery: same steps, notes and verdict", async () => {
  const d = dice(14);
  for (let i = 0; i < 2500; i++) {
    const card = () => d.one<Json>([null, ...Array(9).fill({ status: d.one(["review", "review", "review", "in_progress", "in_progress", "todo"]), deliveryBranch: "topics/a", deliveryCommit: d.one(["c1", "c1", "c1", null]) })]);
    const maybe = (v: () => Json) => (d.chance(0.05) ? err("boom") : ok(v()));
    const steady = d.chance(0.5) ? card() : undefined;
    const script = {
      declared: d.chance(0.95), card: steady !== undefined ? [steady] : Array.from({ length: 6 }, card), checkout: Array.from({ length: 3 }, () => maybe(() => d.one([null, "/wt", "/wt", "/wt"]))),
      leg: Array.from({ length: 5 }, () => maybe(() => d.chance(0.6))), target: Array.from({ length: 4 }, () => d.one([null, "realigned1", "realigned2"])), reattach: [true, d.chance(0.5), false],
      exists: Array.from({ length: 4 }, () => d.chance(0.85)), cancel: [maybe(() => null)], recapture: [maybe(() => null)], tryLand: [maybe(() => null)], redComment: [maybe(() => d.one([null, "red"]))],
    };
    const maxLegs = d.one([2, 6]), beforeReview = d.chance(0.5);
    expect(digest({ script, ...(await driver.ask({ op: "meter", script, maxLegs, beforeReview })) })).toBe(ref("meter"));
  }
});

test("the visual proof of a node delivery, on real worktrees", async () => {
  const c = ["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null"];
  const proof = [["sh", "-c", "test -e node_modules && echo {} > proof.json"], ["git", "add", "proof.json"], [...c, "commit", "-qm", "proof"]];
  const cases: Json[] = [{ steps: proof }, { steps: [] }, { steps: proof, touches: false }, { steps: proof, bare: true }, { steps: proof, floor: ["Memoria bassa."] }, { steps: proof, floor: ["Memoria bassa.", null] }, { steps: [], fails: "no browser" },
    { steps: [...proof, ["git", "update-ref", "refs/heads/topics/card", "refs/heads/newer"]] }, { steps: proof, missing: true }, { steps: proof, client: true }];
  for (const [n, k] of cases.entries()) {
    const run = async () => {
      const dir = join(root, `proof-${n}`);
      const { repo } = repoPair(dir);
      if (!k.missing) git(repo, "branch", "topics/card");
      git(repo, "checkout", "-qb", "newer"); commit(repo, "newer.txt"); git(repo, "checkout", "-q", "main");
      if (!k.bare) mkdirSync(join(repo, "node_modules"));
      if (k.client) { mkdirSync(join(repo, "client")); writeFileSync(join(repo, "client/package.json"), "{}"); }
      const script = { repo, touches: k.touches ?? true, floor: k.floor ?? [null], steps: k.steps, fails: k.fails ?? null }, scratch = join(dir, "scratch");
      const answer = await driver.ask({ op: "proof", script, root: scratch });
      const log = Bun.spawnSync(["git", "log", "--format=%s", "topics/card", "--"], { env: gitEnv(), cwd: repo }).stdout.toString();
      return { tip: answer.tip === null ? null : answer.tip === git(repo, "rev-parse", "topics/card"), calls: answer.calls, log, trees: git(repo, "worktree", "list").split("\n").length };
    };
    expect({ n, ...(await run()) }).toEqual({ n, ...ref(`visual proof ${n}`) });
  }
});


test("the gates of a land and the card loaded after them", async () => {
  const seen = new Set<number | string>();
  const queues: Json[] = [null, ...[false, true].flatMap((refused) => [false, true].flatMap((forced) => [null, "w"].map((warning) => ({ refused, forced, warning }))))];
  for (const queue of queues) for (const checksRed of [false, true]) for (const force of [false, true]) for (const card of [null, { id: "t" }]) {
    const want = ref("gate and load");
    const got = await driver.ask({ op: "gateLoad", script: { cards: { t: card } }, queue, checksRed, force });
    expect({ queue, checksRed, force, card, ...got }).toEqual({ queue, checksRed, force, card, ...want });
    seen.add(want.answer.response ? want.answer.response.status : "through");
  }
  expect([...seen].map(String).sort()).toEqual(["404", "409", "through"]);
});

test("the queue mode of the repo behind a card, fresh for the pre-review gate and not for the land", async () => {
  const { repo } = repoPair(join(root, "mode"));
  git(repo, "remote", "set-url", "origin", "https://github.com/o/r.git");
  const bare = join(root, "mode-no-origin");
  git(root, "init", "-q", bare);
  const line = 'gh api graphql -f query=query($o:String!,$n:String!){repository(owner:$o,name:$n){mergeQueue(branch:"main"){url}}} -f o=o -f n=r';
  const answers = [['{"data":{"repository":{"mergeQueue":{"url":"u"}}}}', 0], ['{"data":{"repository":{"mergeQueue":null}}}', 0], ["", 1]] as const;
  const seen = new Set<string>();
  for (const [out, code] of answers) for (const saved of [null, true, false]) for (const path of [repo, bare, null]) for (const fresh of [false, true]) {
    const file = { repos: saved === null ? {} : { "o/r": { on: saved, at: 5 } } };
    const bun = ref("card queue mode");
    const got = await driver.ask({ op: "cardQueueMode", path, fresh, file, repo: path === bare ? err("no origin") : ok("o/r"), script: { [line]: { code, out, err: "" } } });
    expect({ out, saved, path, fresh, got }).toEqual({ out, saved, path, fresh, got: bun });
    seen.add(`${fresh} ${bun}`);
  }
  expect([...seen].sort()).toEqual(["false off", "false on", "false unknown", "true off", "true on", "true unknown"]);
});

test("the pull requests of a branch, as GitHub lists them", async () => {
  const rows = [{ number: 1, state: "open", merged_at: null, head: { sha: H } }, { number: 2, state: "closed", merged_at: "2026-01-01T00:00:00Z", head: {} }, { number: 3, state: "closed", merged_at: "" }];
  const answers = [[JSON.stringify(rows), 0], ["[]", 0], ["{}", 0], ["[null]", 0], ["<html>", 0], ["", 0], [JSON.stringify(rows), 1]] as const;
  for (const [out, code] of answers) for (const branch of ["topics/a", "topics/à b&c=#1"]) {
    const [pulls, line] = ref(`branch pulls ${branch}`);
    const got = await driver.ask({ op: "branchPulls", branch, script: { [line]: { code, out, err: "" } } });
    expect({ out, code, ...got }).toEqual({ out, code, pulls, calls: [line] });
  }
});

test("the delivery probes when git cannot tell: no checkout, no origin", async () => {
  const { repo } = repoPair(join(root, "probes-offline"));
  const head = git(repo, "rev-parse", "HEAD");
  git(repo, "remote", "set-url", "origin", "/nowhere");
  for (const path of [repo, ""]) for (const branch of ["main", "topics/none"]) for (const sha of [head, "e".repeat(40)]) {
    const query = { deliveryBranch: branch, earlierBranches: ["topics/none"], priorCommit: sha };
    const probe = ref("offline probes");
    const got = await driver.ask({ op: "probes", repo: path, branch, commit: sha, query, pulls: {} });
    expect({ path, query, facts: got.facts, place: got.place }).toEqual({ path, query, ...probe });
  }
});
