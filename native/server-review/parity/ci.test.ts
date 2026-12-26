/**
 * Behavioural parity of the `ci` group: the Bun services and their Rust
 * translation (`native/server-review/src/ci`) on the same inputs.
 *
 *   cargo build --no-default-features --features ci --bin driver_ci   (in native/server-review)
 *   bun test native/server-review/parity/ci.test.ts
 *
 * The Bun tests of these services are imported as they are, with the services
 * wrapped: every call they make is recorded and then repeated on Rust, with the
 * same answers to the same port calls. Seeded random inputs go the same way.
 * No call ever reaches GitHub: `gh` and `git` of the port blocks are fakes.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fakeTools, callList, clean, isRecording, normalize, recorder, replay, same, seeded, startDriver, Tally, type Entry, type Reply } from "./ci-support";

const tools = fakeTools();
Object.assign(process.env, { TOPICS_GITHUB_RATE: "1000", TOPICS_GITHUB_BURST: "1000", GH_CONFIG_DIR: tools.ghConfig });
delete process.env.TOPICS_GITHUB_BULK_REMOTE;
delete process.env.TOPICS_GITHUB_QUEUE_MAX;
const realPath = process.env.PATH!;
const driverEnv = { ...process.env, PATH: `${tools.bin}:${realPath}` };
const driver = startDriver(driverEnv);

// ── the originals, then the wrappers ────────────────────────────────────────

const S = "../../../server/services";
const evidence = { ...(await import("../../../server/services/ci-evidence")) };
const failLog = { ...(await import("../../../server/services/ci-fail-log")) };
const fault = { ...(await import("../../../server/services/ci-evidence-fault")) };
const supersede = { ...(await import("../../../server/services/ci-supersede")) };
const zeroJob = { ...(await import("../../../server/services/ci-zero-job-rerun")) };
const etag = { ...(await import("../../../server/services/github-etag")) };
const reread = { ...(await import("../../../server/services/pr-checks-reread")) };
const gate = { ...(await import("../../../server/services/github-gate")) };
const testkit = await import("../../../server/services/ci-evidence.testkit");

type Pure = { call: string; args: Record<string, unknown>; ts: unknown };
const pureCases = new Map<string, Pure>();
const effects: Array<{ label: string; input: unknown; run: () => Promise<[unknown, unknown]> }> = [];
let skippedRealClock = 0;
const plain = (v: unknown) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));

function record(call: string, args: Record<string, unknown>, ts: unknown) {
  const a = plain(args);
  pureCases.set(`${call}:${JSON.stringify(a)}`, { call, args: a, ts: plain(ts) });
}

/** A pure function of Bun that also notes its input for Rust. */
function noted<F extends (...a: any[]) => any>(call: string, fn: F, args: (...a: Parameters<F>) => Record<string, unknown>): F {
  return ((...a: Parameters<F>) => {
    const ts = fn(...a);
    record(call, args(...a), ts);
    return ts;
  }) as F;
}

const map = (m?: Map<number, unknown>) => [...(m ?? [])];

const W = {
  latestCiRun: noted("latestCiRun", evidence.latestCiRun, (sha, runs, workflow) => ({ sha, runs, workflow })),
  runAttempt: noted("runAttempt", evidence.runAttempt, (run) => ({ run })),
  readE2eEvidence: noted("readE2e", evidence.readE2eEvidence, (sha, runs, jobs) => ({ sha, runs, jobs })),
  readUnitEvidence: noted("readUnit", evidence.readUnitEvidence, (sha, runs, jobs) => ({ sha, runs, jobs })),
  readGatesEvidence: noted("readGates", evidence.readGatesEvidence, (sha, runs, jobs) => ({ sha, runs, jobs })),
  readGenericJobEvidence: noted("readGenericJob", evidence.readGenericJobEvidence, (jobName, sha, runs, jobs, workflow, jobsOfRun) => ({ jobName, sha, runs, jobs, workflow, jobsOfRun: map(jobsOfRun) })),
  readVisualEvidence: noted("readVisual", evidence.readVisualEvidence, (sha, runs, jobsOfRun) => ({ sha, runs, jobsOfRun: map(jobsOfRun) })),
  readCiEvidence: noted("readCiEvidence", evidence.readCiEvidence, (check, sha, runs, jobs, jobsOfRun) => ({ check, sha, runs, jobs, jobsOfRun: map(jobsOfRun) })),
  runRedElsewhere: noted("runRedElsewhere", evidence.runRedElsewhere, (run, jobs) => ({ run, jobs })),
  ciCheckRun: noted("ciCheckRun", evidence.ciCheckRun, (check, outcome, ms, ctx, failRows) => ({ check, outcome, ms, ...ctx, failRows: failRows ?? [] })),
  ciNotMeasured: noted("ciNotMeasured", evidence.ciNotMeasured, (check, reason, extra) => ({ check, reason, ...extra })),
  ciRemeasurable: noted("ciRemeasurable", evidence.ciRemeasurable, (rows) => ({ rows })),
  ciRowOfThisHead: noted("ciRowOfThisHead", evidence.ciRowOfThisHead, (row, check, commit) => ({ row, check, commit })),
  ciSkipped: noted("ciSkipped", evidence.ciSkipped, (check, reason) => ({ check, reason })),
  repoFromRemote: noted("repoFromRemote", evidence.repoFromRemote, (url) => ({ url })),
  otherPullRequestHoldsScreenshotLabel: noted("otherHoldsLabel", evidence.otherPullRequestHoldsScreenshotLabel, (prs, pr) => ({ prs, pr })),
  failLogExcerpt: noted("failLogExcerpt", failLog.failLogExcerpt, (log) => ({ log })),
  isBoardFault: noted("isBoardFault", fault.isBoardFault, (error) => ({ error })),
  pushRejectedAsNonFastForward: noted("pushRejected", fault.pushRejectedAsNonFastForward, (out) => ({ out })),
  splitIncluded: noted("splitIncluded", etag.splitIncluded, (out) => ({ out })),
  slimBody: noted("slimBody", etag.slimBody, (body) => ({ body })),
  judgeRollup: noted("judgeRollup", reread.judgeRollup, (rollup) => ({ rollup })),
  isGithubCall: noted("isGithubCall", gate.isGithubCall, (argv) => ({ argv })),
  githubLane: noted("githubLane", gate.githubLane, (argv) => ({ argv })),
  githubGateConfig: noted("githubGateConfig", gate.githubGateConfig, (env) => ({ env: env ?? { ...process.env } })),
  parsePrefix: noted("parsePrefix", gate.parsePrefix, (raw) => ({ raw })),
  bulkScript: noted("bulkScript", gate.bulkScript, (calls, rate) => ({ calls, rate })),
  parseBulkOutput: noted("parseBulkOutput", gate.parseBulkOutput, (out, count) => ({ out, count })),
  shellQuote: noted("shellQuote", gate.shellQuote, (text) => ({ text })),
};

/** `awaitCiEvidence` of Bun, then the same round on Rust with the same answers. */
const awaitCi: typeof evidence.awaitCiEvidence = async (input, deps = {}) => {
  if (!deps.port || !deps.now) {
    skippedRealClock += 1;
    return evidence.awaitCiEvidence(input, deps);
  }
  const start = deps.now();
  let stopAt: number | null = null;
  const stopping = () => {
    const stop = deps.stopping?.() ?? false;
    if (stop && stopAt === null) stopAt = 1_000_000 + deps.now!() - start;
    return stop;
  };
  const rec = recorder({ now: deps.now, stopping: deps.stopping });
  let ts: any;
  let thrown: unknown;
  try {
    const rows = await evidence.awaitCiEvidence(
      { ...input, onFault: (step, error) => { rec.event("onFault", [step, error]); input.onFault?.(step, error); } },
      { ...deps, port: rec.port(deps.port), stopping, onCiWait: (links) => { rec.event("onCiWait", [links]); deps.onCiWait?.(links); } },
    );
    ts = { rows: plain(rows) };
  } catch (e) {
    thrown = e;
    ts = (e as Error).constructor.name === "ChecksInterruptedError" ? { interrupted: true } : { threw: String(e) };
  }
  // A stop that a port call raised travels with that call's answer, not as a time.
  const raisedByPort = rec.log.some((e) => e.answer?.stop);
  const sent = plain({
    input: { cwd: input.cwd, sha: input.sha, taskId: input.taskId, checks: input.checks, branch: input.branch },
    opts: { pollMs: deps.pollMs, deadlineMs: deps.deadlineMs, noRunGraceMs: deps.noRunGraceMs, apiErrorsMax: deps.apiErrorsMax },
    stopAt: raisedByPort ? null : stopAt,
  });
  const log: Entry[] = rec.log;
  effects.push({
    label: "awaitCiEvidence",
    input: { ...sent, portAnswers: log },
    run: async () => {
      const back = replay(log);
      const { now: _now, ...rust } = await driver.call("awaitCiEvidence", sent, back.remote);
      return [{ ...ts, calls: callList(log) }, { ...rust, calls: back.asked }];
    },
  });
  if (thrown) throw thrown;
  return ts.rows;
};

/** A function of Bun that works through a port: record it, replay it. */
async function mirrored<T>(call: string, args: Record<string, unknown>, rec: ReturnType<typeof recorder>, run: () => Promise<T>, shape: (v: T) => unknown = (v) => v): Promise<T> {
  const value = await run();
  const ts = plain(shape(value));
  const sent = plain(args);
  effects.push({
    label: call,
    input: { ...sent, portAnswers: rec.log },
    run: async () => {
      const back = replay(rec.log);
      const rust = await driver.call(call, sent, back.remote);
      return [{ result: ts, calls: callList(rec.log) }, { result: rust, calls: back.asked }];
    },
  });
  return value;
}

const closeDraft: typeof evidence.closeCiDraft = (input, deps = {}) => {
  if (!deps.port || isRecording(deps.port)) return evidence.closeCiDraft(input, deps);
  const rec = recorder();
  return mirrored("closeCiDraft", { ...input }, rec, () => evidence.closeCiDraft(input, { port: rec.port(deps.port) }));
};

function onPort<F extends (port: any, input: any) => Promise<any>>(call: string, fn: F, shape: (v: any) => unknown = (v) => v): F {
  return ((port: any, input: any) => {
    if (isRecording(port)) return fn(port, input);
    const rec = recorder();
    return mirrored(call, { ...input }, rec, () => fn(rec.port(port), input), shape);
  }) as F;
}

const rerunZero: typeof zeroJob.rerunZeroJobRuns = (args) => {
  const rec = recorder();
  const now = (args.now ?? Date.now)();
  return mirrored("rerunZeroJobRuns", { taskId: args.taskId, repo: args.repo, commit: args.commit, anyWorkflow: args.workflowPath === null, now }, rec,
    () => zeroJob.rerunZeroJobRuns({ ...args, now: () => now, port: rec.port(args.port), store: rec.store(args.store) }));
};

const pureOf = (module: Record<string, unknown>) => Object.fromEntries(Object.keys(module).filter((k) => k in W).map((k) => [k, W[k as keyof typeof W]]));
const supersedeWrapped = {
  supersedePreviousDelivery: onPort("supersedePreviousDelivery", supersede.supersedePreviousDelivery),
  closeOtherRounds: onPort("closeOtherRounds", supersede.closeOtherRounds),
  supersedeEarlierRounds: onPort("supersedeEarlierRounds", supersede.supersedeEarlierRounds),
  reusablePullRequest: onPort("reusablePullRequest", supersede.reusablePullRequest),
};

mock.module(`${S}/ci-evidence`, () => ({ ...evidence, ...pureOf(evidence), awaitCiEvidence: awaitCi, closeCiDraft: closeDraft }));
mock.module(`${S}/ci-fail-log`, () => ({ ...failLog, ...pureOf(failLog) }));
mock.module(`${S}/ci-evidence-fault`, () => ({ ...fault, ...pureOf(fault) }));
mock.module(`${S}/ci-supersede`, () => ({ ...supersede, ...supersedeWrapped }));
mock.module(`${S}/ci-zero-job-rerun`, () => ({ ...zeroJob, rerunZeroJobRuns: rerunZero }));
mock.module(`${S}/github-etag`, () => ({ ...etag, ...pureOf(etag) }));
mock.module(`${S}/pr-checks-reread`, () => ({ ...reread, ...pureOf(reread) }));
mock.module(`${S}/github-gate`, () => ({ ...gate, ...pureOf(gate) }));

// The Bun tests of the group, each run for its inputs.
const SOURCES = [
  "ci-evidence-wait", "ci-evidence-verdict", "ci-evidence-workflows", "ci-evidence-redelivery", "ci-evidence-remeasure",
  "ci-evidence-visual", "ci-evidence-stopped-shards", "ci-evidence-gates", "ci-evidence", "ci-evidence-fault",
  "ci-fail-log", "ci-supersede", "ci-zero-job-rerun",
];
for (const name of SOURCES) await describe(`inputs of ${name}.test.ts`, async () => { await import(`${S}/${name}.test.ts`); });

const counts: Record<string, number> = {};
const silence = () => { const warn = console.warn; console.warn = () => {}; return () => { console.warn = warn; }; };

async function runEffects(tally: Tally, from: typeof effects) {
  for (const effect of from) {
    const [ts, rust] = await effect.run();
    const extraOnly = effect.label === "reusablePullRequest" && onlyRef(ts, rust);
    tally.check(extraOnly ? "reusablePullRequest (extra fields of the listing only)" : effect.label, effect.input, ts, rust);
  }
}

/** Same calls and same pull request: Bun hands back the listed object, Rust the reference alone. */
function onlyRef(ts: any, rust: unknown) {
  const value = ts.result?.value;
  if (!value) return false;
  const { headRefName: _h, title: _t, isDraft: _d, ...ref } = value;
  return same({ ...ts, result: { ...ts.result, value: ref } }, rust);
}

async function runPure(tally: Tally, cases: Pure[]) {
  for (let i = 0; i < cases.length; i += 500) {
    const batch = cases.slice(i, i + 500);
    const answers = await Promise.all(batch.map((c) => driver.call(c.call, c.args).catch((e: Error) => ({ driverError: e.message }))));
    // An empty workflow name is told apart, so it cannot hide another difference.
    batch.forEach((c, j) => tally.check(c.call === "readGenericJob" && c.args.workflow === "" ? 'readGenericJob (workflow "")' : c.call, c.args, c.ts, answers[j]));
  }
}

/** Runs `body`, which only fills `pureCases`, and compares what it added. */
async function pureBlock(block: string, body: () => void) {
  const before = new Set(pureCases.keys());
  body();
  const tally = new Tally();
  await runPure(tally, [...pureCases].filter(([k]) => !before.has(k)).map(([, v]) => v));
  counts[block] = tally.count;
  expect(tally.report()).toEqual(clean);
}

describe("replay of the Bun tests", () => {
  test("pure functions, on the inputs of the Bun tests", async () => {
    const tally = new Tally();
    await runPure(tally, [...pureCases.values()]);
    counts["pure functions from Bun tests"] = tally.count;
    expect(tally.report()).toEqual(clean);
  }, 120_000);

  test("port functions, on the scenarios of the Bun tests", async () => {
    const tally = new Tally();
    await runEffects(tally, effects.splice(0));
    counts["port scenarios from Bun tests"] = tally.count;
    counts["awaitCiEvidence calls of the Bun tests not replayed (real clock)"] = skippedRealClock;
    expect(tally.report()).toEqual(clean);
  }, 300_000);
});

// ── pure functions: random inputs and hand cases ────────────────────────────

const SHA = testkit.SHA;
const OTHER = "b".repeat(40);
const UNIT_STEP = evidence.UNIT_STEP;
const STEPS = [UNIT_STEP, ...Object.values(evidence.GATES_STEPS), "E2E dei file toccati (pull request, per gli scatti)", "Warn on a red touched spec", "Bundle size budget", "Setup Bun", "spec-flow check"];
const JOBS = ["prepare-e2e", "changes", "e2e", "e2e (0)", "e2e (1)", "e2e (12)", "e2e (x)", "e2e ()", "check", "gates", "unit", "unit (1)", evidence.PR_SCREENS_JOB, "screens", "regenerate", "commit-baselines", "build", "build (20)"];
const PATHS = [".github/workflows/ci.yml", ".github/workflows/ci.yml@refs/heads/main", ".github/workflows/visual.yml", ".github/workflows/visual.yml@x", ".github/workflows/chain.yml", ".github/workflows/ci.yml.bak"];
const CHECKS = ["github-ci:e2e", "github-ci:unit", "github-ci:gates", "github-ci:build", "github-ci:chain.yml/build", " github-ci:e2e ", "github-ci:visual.yml/screens", "github-ci:", "github-ci:chain.yml/", "github-ci:a/b.yml/c", "bun run test"].map((cmd, i) => ({ name: `row-${i}`, cmd }));

type Rand = ReturnType<typeof seeded>;
const conclusion = (r: Rand) => r.pick(["success", "success", "success", "success", "failure", "failure", "cancelled", "skipped", "timed_out", "neutral", null]);
const status = (r: Rand) => r.pick(["completed", "completed", "completed", "in_progress", "queued"]);
const randomStep = (r: Rand, name = r.pick(STEPS)) => ({ name, status: status(r), conclusion: conclusion(r) });
function randomJob(r: Rand, name = r.pick(JOBS)) {
  let steps = r.some(3, () => randomStep(r));
  if (name === "gates" && r.chance(0.7)) steps = [...Object.values(evidence.GATES_STEPS).map((n) => (r.chance(0.8) ? { name: n, status: "completed", conclusion: "success" } : randomStep(r, n))), ...steps];
  if (name === "check" && r.chance(0.7)) steps = [randomStep(r, UNIT_STEP), ...steps];
  return { id: r.int(10_000), name, status: status(r), conclusion: conclusion(r), steps };
}
function randomRun(r: Rand, id = r.int(100)) {
  const attempt = r.pick([undefined, 1, 1, 2, 3, 0, -1, 1.7]);
  return {
    id, head_sha: r.chance(0.85) ? SHA : OTHER, event: r.chance(0.9) ? "pull_request" : r.pick(["push", "merge_group"]),
    path: r.chance(0.6) ? PATHS[0]! : r.pick(PATHS), status: status(r), conclusion: conclusion(r),
    html_url: `https://github.com/o/r/actions/runs/${id}`, ...(attempt === undefined ? {} : { run_attempt: attempt }),
  };
}

const outcomeKinds: Record<string, number> = {};

function readAll(r: Rand) {
  const runs = r.some(4, () => randomRun(r));
  // Whole suites of jobs often enough to reach the green paths, noise otherwise.
  const suite = ["changes", "prepare-e2e", "e2e (1)", "e2e (2)", "check", "gates", "unit", evidence.PR_SCREENS_JOB];
  const mode = r.pick(["noise", "green", "stopped", "deferred"] as const);
  const jobs = mode === "noise" ? r.some(7, () => randomJob(r)) : suite.filter(() => r.chance(0.85)).map((name) => {
    const made = randomJob(r, name);
    if (r.chance(0.2)) return made;
    const how = name.startsWith("e2e (") ? (mode === "stopped" ? "failure" : mode === "deferred" ? "skipped" : "success") : "success";
    return { ...made, status: "completed", conclusion: how };
  });
  const jobsOfRun = new Map<number, any[]>(runs.filter(() => r.chance(0.8)).map((run) => [run.id, r.some(4, () => randomJob(r, r.pick(["screens", "regenerate", "commit-baselines", "build", "test"])))]));
  const sha = r.chance(0.95) ? SHA : OTHER;
  const workflow = r.pick([null, undefined, "", "chain.yml", "visual.yml"]);
  W.latestCiRun(sha, runs as any, workflow);
  if (runs[0]) W.runAttempt(runs[0] as any);
  W.readE2eEvidence(sha, runs as any, jobs);
  W.readUnitEvidence(sha, runs as any, jobs);
  W.readGatesEvidence(sha, runs as any, jobs);
  W.readGenericJobEvidence(r.pick(["build", "check", "gates"]), sha, runs as any, jobs, workflow ?? null, jobsOfRun);
  W.readVisualEvidence(sha, runs as any, jobsOfRun);
  W.runRedElsewhere((runs[0] ?? null) as any, jobs);
  const check = r.pick(CHECKS);
  const outcome = W.readCiEvidence(check, sha, runs as any, jobs, jobsOfRun);
  outcomeKinds[outcome.kind] = (outcomeKinds[outcome.kind] ?? 0) + 1;
  if (outcome.kind !== "pending") {
    const row = W.ciCheckRun(check, outcome, r.int(100_000), r.pick([{}, { repo: "o/r" }, { repo: "o/r", prUrl: "https://github.com/o/r/pull/5" }, { repo: "", prUrl: "" }]), r.chance(0.3) ? ["(fail) a > b"] : []);
    W.ciRowOfThisHead(row, check, r.pick([SHA, OTHER, SHA.slice(0, 7), SHA.slice(0, 6), "", null]));
    const rows = [row, W.ciSkipped(check, "nothing"), W.ciNotMeasured(check, "late", { run: (runs[0] ?? null) as any, transient: r.chance(0.5), ms: r.int(9), prUrl: "u" })];
    W.ciRemeasurable(rows.filter(() => r.chance(0.6)));
  }
}

function strings(r: Rand) {
  const glue = (parts: readonly string[], max: number, sep = "") => r.some(max, () => r.pick(parts)).join(sep);
  const stamp = "2026-12-24T10:00:01.1234567Z ";
  W.failLogExcerpt(glue([`${stamp}(fail) a > b`, `${stamp}(pass) c`, `${stamp}  error: boom  `, `job\tstep\t${stamp}at f (x.ts:1)`, "", "   ", "(fail) bare", "(skip) s", "(todo) t", `${stamp}\t(fail) tab`, "(failx) no", "\r", "\ufeff(fail) bom", ...Array.from({ length: 6 }, (_, i) => `line ${i}`)], 60, r.pick(["\n", "\r\n"])));
  W.isBoardFault(glue(["git push exited 137: ", "killed after 300 s", "Could not resolve host", "unable to access", "Failed to connect", "connection timed out", "Connection reset", "HTTP 502", "http 404", "HTTP 401", "permission denied (publickey", "gh auth login", "pre-push hook declined", " ", "not logged in", "EARLY EOF", "SSL certificate"], 3));
  W.pushRejectedAsNonFastForward(glue(["! [rejected] (non-fast-forward)", "[rejected] (fetch first)", "[rejected] (stale info)", "[remote rejected] (hook)", "\n", "To github.com"], 4, "\t"));
  W.splitIncluded(glue(["HTTP/2.0 200 OK", "HTTP/1.1 304 Not Modified", "HTTP/2 ", "Etag: W/\"abc\"", "ETag:   \"x\"  ", "etag:", "Server: gh", "", "{\"jobs\":[]}", "not json"], 8, r.pick(["\n", "\r\n"])));
  const value = (depth: number): unknown => r.pick([null, true, 1, 2.5, 12345678901, "s", "è \"q\"", ...(depth < 3 ? [[value(depth + 1)], { name: "n", a: value(depth + 1) }, { steps: [value(depth + 1)] }] : [])]);
  const item = () => (r.chance(0.8) ? { id: r.int(9), repository: value(1), steps: r.pick([value(1), [{ name: "n", status: "completed", conclusion: null, number: 1 }, null]]), labels: value(1) } : value(1));
  W.slimBody(r.chance(0.9) ? JSON.stringify(r.chance(0.8) ? { total_count: 1, [r.pick(["jobs", "workflow_runs", "other"])]: r.chance(0.9) ? r.some(3, item) : value(1) } : value(0)) : glue(["{", "}", "x", "[]"], 4));
  const word = () => r.pick(["SUCCESS", "success", "FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED", "ERROR", "NEUTRAL", "SKIPPED", "CANCELLED", "PENDING", "", null]);
  W.judgeRollup(r.some(4, () => Object.fromEntries(Object.entries({ name: r.pick([undefined, "a", null]), context: r.pick([undefined, "ctx"]), status: r.pick([undefined, "COMPLETED", "IN_PROGRESS", ""]), conclusion: r.pick([undefined, word()]), state: r.pick([undefined, word()]) }).filter(([, v]) => v !== undefined))) as any);
  W.repoFromRemote(r.pick(["", " "]) + r.pick(["git@github.com:", "ssh://git@github.com/", "https://github.com/", ["https://x:tok", "github.com/"].join("@"), "https://gitlab.com/", "http://github.com/"]) + r.pick(["o/r", "o-1/r.name", "o/r/x", "o", "o/r_2", "è/r"]) + r.pick(["", ".git", "/", ".git/", "\n", ".git.git"]));
  W.otherPullRequestHoldsScreenshotLabel(r.some(3, () => ({ number: r.int(3), ...(r.chance(0.8) ? { labels: r.some(2, () => ({ name: r.pick(["aggiorna-screenshot", "x"]) })) } : {}) })), r.int(3));
  const argv = r.some(6, () => r.pick(["gh", "git", "gh.exe", "git.exe", "/usr/bin/git", "C:\\x\\gh.exe", "-C", "-c", "--git-dir", "--work-tree", "-q", "push", "fetch", "pull", "ls-remote", "clone", "status", "run", "cancel", "x"]));
  W.isGithubCall(argv);
  W.githubLane(r.chance(0.5) ? argv : ["gh", "run", r.pick(["cancel", "rerun"]), "1"]);
  const num = () => r.pick([undefined, "", " ", "0", "1", "2.7", "0.5", "-1", "abc", "1e3", " 4 ", "0x10", "Infinity", "NaN", "5.", ".5", "+5", "1_0"]);
  const prefix = () => r.pick([undefined, "", "  ", "ssh node", " ssh   -p 2 node ", "[\"ssh\",\"n\"]", "[]", "[1]", "[\"a\",\"\"]", "[oops", "ssh"]);
  W.githubGateConfig(Object.fromEntries(Object.entries({ TOPICS_GITHUB_RATE: num(), TOPICS_GITHUB_BURST: num(), TOPICS_GITHUB_QUEUE_MAX: num(), TOPICS_GITHUB_BULK_MIN: num(), TOPICS_GITHUB_BULK_REMOTE: prefix() }).filter(([, v]) => v !== undefined)) as Record<string, string>);
  W.parsePrefix(prefix());
  const text = () => glue(["a", " ", "'", "\"", "$(x)", "\\", "\n", "è", "🚀"], 6);
  W.shellQuote(text());
  W.bulkScript(r.some(4, () => r.some(3, text)), r.pick([1, 2, 3, 0.3, 7, 16, 1000, 0.1, 1600, 2000, 0.8]));
  W.parseBulkOutput(glue([`${gate.BULK_MARK} 0 0`, `${gate.BULK_MARK} 1 1`, `${gate.BULK_MARK} 2 130  `, `${gate.BULK_MARK} 9 0`, `${gate.BULK_MARK} x 0`, `noise ${gate.BULK_MARK} 0 1`, `${gate.BULK_MARK} 0 1 extra`, "out"], 6, r.pick(["\n", "\r\n"])), r.int(5));
}

describe("pure functions", () => {
  test("3000 random runs, jobs and steps through the readers and the rows", async () => {
    const r = seeded(1);
    await pureBlock("readers and rows on random inputs (comparisons)", () => { for (let i = 0; i < 3000; i++) readAll(r); });
    counts["random reader inputs"] = 3000;
    // The generator has to reach every outcome.
    expect(Object.keys(outcomeKinds).sort()).toEqual(["deferred", "fail", "notMeasured", "pass", "pending"]);
  }, 180_000);

  test("1500 random strings, environments and argvs", async () => {
    const r = seeded(2);
    await pureBlock("strings, config and argv on random inputs", () => { for (let i = 0; i < 1500; i++) strings(r); });
  }, 120_000);
});

// ── awaitCiEvidence and the other port functions, random ────────────────────

const TASK = "12345678-card";

/** A port whose answers follow the seed: the runs move on at every listing. */
function randomPort(r: Rand, stop: { now: boolean }) {
  const okay = <T>(value: T) => ({ ok: true as const, value });
  const no = (error = r.pick(["HTTP 502", "boom", "gh: not logged in", "killed after 60 s", ""])) => ({ ok: false as const, error });
  const or = <T>(p: number, value: () => T) => (r.chance(p) ? no() : okay(value()));
  const stopOn = r.chance(0.05) ? 1 + r.int(12) : 0;
  let calls = 0;
  const tick = () => { if (++calls === stopOn) stop.now = true; };
  let poll = 0;
  let runs: any[] = [];
  const workflows = [".github/workflows/ci.yml", ".github/workflows/ci.yml", ".github/workflows/visual.yml", ".github/workflows/chain.yml"];
  let current = [randomRun(r, 10)];
  const frame = () => {
    poll += 1;
    if (poll === 1 || r.chance(0.45)) {
      current = r.chance(0.12) ? [] : workflows.filter((_, i) => i === 0 || r.chance(0.25)).map((path, i) => ({
        ...randomRun(r, 10 + i + (r.chance(0.08) ? 20 : 0)), head_sha: SHA, event: "pull_request", path, run_attempt: r.pick([1, 1, 1, 2]),
      }));
    }
    return current;
  };
  const jobsSeen = new Map<number, any[]>();
  const jobsFor = (id: number) => {
    const path = runs.find((x) => x.id === id)?.path ?? "";
    if (!jobsSeen.has(id) || r.chance(0.4)) {
      const names = path.includes("visual") ? ["screens", "regenerate", "commit-baselines"] : path.includes("chain") ? ["build", "test"] : ["changes", "prepare-e2e", "e2e (1)", "e2e (2)", "check", "gates", "unit (1)"];
      const stepOk = (name: string) => ({ name, status: "completed", conclusion: "success" });
      const base = r.pick(["good", "good", "mixed", "none"] as const);
      jobsSeen.set(id, base === "none" ? [] : names.filter(() => r.chance(0.92)).map((name) => {
        if (base === "mixed" && r.chance(0.5)) return randomJob(r, name);
        const steps = name === "check" ? [stepOk(UNIT_STEP)] : name === "gates" ? Object.values(evidence.GATES_STEPS).map(stepOk) : [];
        return { id: id * 100 + names.indexOf(name), name, status: "completed", conclusion: r.chance(0.05) ? "failure" : "success", steps };
      }));
    }
    return jobsSeen.get(id)!;
  };
  const sometimesPr = (n: number) => ({ number: n, url: `https://github.com/o/r/pull/${n}`, headRefName: r.pick(["topics/card", "topics/old", "main", "topics/x"]), headRefOid: r.pick([SHA, OTHER, OTHER]), title: `board: x (card ${r.pick(["12345678", "12345678", "99999999"])})`, isDraft: r.chance(0.8) });
  const methods: Record<string, (...a: any[]) => any> = {
    ownCommits: () => or(0.04, () => r.pick([0, 1, 2, 2, 2, 2, 2, 2, 2, 2])),
    branch: () => or(0.06, () => r.pick(["topics/card", "topics/card", "topics/card", "main", ""])),
    repo: () => or(0.04, () => "o/r"),
    push: () => or(0.06, () => (r.chance(0.2) ? "non-fast-forward" : "pushed")),
    remoteHead: () => or(0.08, () => r.pick(["c".repeat(40), "d".repeat(40), null])),
    inReflog: () => or(0.08, () => r.chance(0.7)),
    contains: () => or(0.1, () => r.chance(0.6)),
    openPullRequest: () => or(0.1, () => (r.chance(0.7) ? { number: 5, url: "https://github.com/o/r/pull/5" } : null)),
    draftPullRequest: () => (r.chance(0.04) ? no("No Commits Between main and topics/card") : or(0.06, () => ({ number: 5, url: "https://github.com/o/r/pull/5" }))),
    closePullRequest: () => or(0.1, () => "closed"),
    deleteRemoteBranch: () => or(0.1, () => r.pick(["deleted", "absent"])),
    carryScreenshotLabel: () => or(0.1, () => r.pick(["carried", "none"])),
    openPullRequests: () => or(0.05, () => r.some(3, () => sometimesPr(1 + r.int(8)))),
    branchRuns: () => or(0.1, () => r.some(3, () => ({ ...randomRun(r), status: r.pick(["queued", "in_progress", "waiting", "pending", "completed"]) }))),
    cancelRun: () => or(0.2, () => undefined),
    runs: () => (r.chance(0.08) ? no() : okay((runs = frame()))),
    jobs: (_repo: string, id: number) => or(0.04, () => jobsFor(id)),
    mergeState: () => or(0.15, () => r.pick(["MERGEABLE", "UNKNOWN", "CONFLICTING", "MERGEABLE"])),
    rerun: () => or(0.25, () => undefined),
    failedLog: () => or(0.2, () => "2026-12-24T10:00:00Z (fail) a > b\n"),
  };
  return Object.fromEntries(Object.entries(methods).map(([name, make]) => [name, async (...a: any[]) => { tick(); return make(...a); }])) as any;
}

describe("awaitCiEvidence", () => {
  test("600 random rounds: rows, port calls, links and faults", async () => {
    const restore = silence();
    const r = seeded(3);
    effects.length = 0;
    const rowCmds = [CHECKS[0]!, CHECKS[1]!, CHECKS[2]!, CHECKS[3]!, CHECKS[4]!];
    for (let i = 0; i < 600; i++) {
      const stop = { now: false };
      const clock = testkit.fakeClock();
      const start = clock.now();
      const stopAfter = r.chance(0.05) ? r.int(8 * 60_000) : Infinity;
      const chosen = rowCmds.filter(() => r.chance(0.4));
      const checks = chosen.length ? (r.chance(0.5) ? chosen.reverse() : chosen) : [r.pick(rowCmds)];
      await awaitCi(
        { cwd: "/tmp/wt", sha: SHA, taskId: TASK, checks, branch: r.pick([undefined, null, "topics/planted", ""]) },
        {
          port: randomPort(r, stop), now: clock.now, sleep: clock.sleep,
          stopping: () => stop.now || clock.now() - start >= stopAfter,
          pollMs: r.pick([60_000, 60_000, 30_500]), deadlineMs: r.pick([3, 8, 15]) * 60_000, noRunGraceMs: r.pick([0, 120_000, 300_000]), apiErrorsMax: r.pick([1, 3, 5]),
        },
      ).catch((e: Error) => { if (e.constructor.name !== "ChecksInterruptedError") throw e; });
    }
    const tally = new Tally();
    await runEffects(tally, effects.splice(0));
    restore();
    counts["random awaitCiEvidence rounds"] = tally.count;
    expect(tally.report()).toEqual(clean);
  }, 600_000);
});

describe("draft cleanup, supersede and zero-job rerun", () => {
  test("random inputs through closeCiDraft, supersede*, reusablePullRequest and rerunZeroJobRuns", async () => {
    const r = seeded(4);
    effects.length = 0;
    for (let i = 0; i < 400; i++) {
      const port = randomPort(r, { now: false });
      const base = { cwd: "/tmp/wt", repo: "o/r", taskId: TASK, branch: r.pick(["topics/card", "main"]), baseBranch: "main" };
      await closeDraft({ cwd: "/tmp/wt", branch: r.pick(["topics/old", " topics/card ", "main", "", "topics/x"]), reason: "done", closePr: r.chance(0.5) }, { port });
      await supersedeWrapped.supersedePreviousDelivery(port, { ...base, sha: SHA, pr: { number: r.int(9), url: "u" } });
      await supersedeWrapped.closeOtherRounds(port, { ...base, keep: r.pick([undefined, 1, 2]), comment: "c" });
      await supersedeWrapped.supersedeEarlierRounds(port, { cwd: "/tmp/wt", taskId: TASK, baseBranch: r.pick(["main", "topics/card"]) });
      await supersedeWrapped.reusablePullRequest(port, { cwd: "/tmp/wt", repo: "o/r", taskId: TASK, sha: SHA });
      let kept = r.chance(0.6) ? { commit: r.pick([SHA, OTHER]), at: r.int(2_000_000), tries: r.int(8) } : undefined;
      const empties = { ...port, jobs: async () => (r.chance(0.1) ? { ok: false, error: "boom" } : { ok: true, value: r.chance(0.5) ? [] : [randomJob(r)] }), runs: async () => (r.chance(0.1) ? { ok: false, error: "boom" } : { ok: true, value: r.some(3, () => randomRun(r)) }) };
      await rerunZero({ taskId: TASK, repo: "o/r", commit: SHA, port: empties as any, store: { get: () => kept, set: (_id: string, rec: any) => { kept = rec; } }, now: () => 2_000_000, ...r.pick([{}, { workflowPath: null }, { workflowPath: ".github/workflows/ci.yml" }]) });
    }
    const tally = new Tally();
    await runEffects(tally, effects.splice(0));
    counts["draft, supersede and zero-job scenarios"] = tally.count;
    expect(tally.report()).toEqual(clean);
  }, 300_000);
});

// ── the real port, on fake gh and git ───────────────────────────────────────

/** A call that answers nothing: Bun has no `value`, the driver writes it as null. */
const unit = (r: any) => (r?.ok && r.value == null ? { ok: true } : r);

const URL5 = "https://github.com/o/r/pull/5";
const included = (status: string, headers: string[], body: string) => `HTTP/2.0 ${status}\r\n${headers.map((h) => `${h}\r\n`).join("")}\r\n${body}`;
const RUN_BODY = JSON.stringify({ total_count: 1, workflow_runs: [{ id: 10, head_sha: SHA, event: "pull_request", path: ".github/workflows/ci.yml", status: "completed", conclusion: null, html_url: "u", run_attempt: 2, repository: { full_name: "o/r" } }] });
const JOB_BODY = JSON.stringify({ jobs: [{ id: 1, name: "check", status: "completed", conclusion: "success", runner: { a: 1 }, steps: [{ name: "s", status: "completed", conclusion: "success", number: 1 }] }] });
const FAILURES: Reply[] = [{ code: 1, err: "boom\n" }, { code: 2, out: "only stdout  \n" }, { code: 128, err: `fatal: ${"x".repeat(600)}` }, { code: 4 }];

describe("the real port on fake gh and git", () => {
  const port = evidence.githubPort();
  const tally = new Tally();

  async function withFakes<T>(run: () => Promise<T>) {
    const path = process.env.PATH;
    process.env.PATH = `${tools.bin}:${realPath}`;
    tools.reset();
    try { return { value: await run(), calls: tools.calls() }; }
    finally { process.env.PATH = path; }
  }

  async function both(method: string, args: unknown[], replies: Reply[], how: { driver?: typeof driver; unordered?: boolean; label?: string } = {}) {
    tools.answer(...replies);
    const ts = await withFakes<any>(() =>
      method === "readPrChecksNow" ? reread.readPrChecksNow(args[0] as string, args[1] as string)
        : method === "commitCiGreen" ? import("../../../server/services/commit-ci-green").then((m) => m.commitCiGreen(args[0] as string, args[1] as string))
          : (port as any)[method](...args));
    tools.reset();
    const rust = await (how.driver ?? driver).call("port", { method, args, home: process.cwd() });
    const calls = (list: string[][]) => (how.unordered ? list.map((c) => c.join("\u0001")).sort() : list);
    // A unit answer of Bun carries no value at all.
    tally.check(how.label ?? method, { args, replies }, { result: method === "rerun" ? unit(ts.value) : ts.value, calls: calls(ts.calls) }, { result: method === "rerun" ? unit(rust) : rust, calls: calls(tools.calls()) });
    return ts;
  }

  async function sweep(method: string, args: unknown[], successes: Reply[][]) {
    for (const replies of successes) await both(method, args, replies);
    for (const failure of FAILURES) await both(method, args, [failure]);
  }

  test("every method of githubPort against Gh and Capped", async () => {
    const w = tools.work;
    const one = (out: string): Reply[] => [{ out }];
    await sweep("ownCommits", [w, SHA, "main"], ["3\n", "0\n", "", "  7  ", "abc", "1.5", "1e2", "0x10", "Infinity"].map(one));
    await sweep("branch", [w], ["topics/card\n", "", "  a b \n"].map(one));
    await sweep("repo", [w], ["git@github.com:o/r.git\n", "https://github.com/o/r\n", "https://gitlab.com/o/r\n", ""].map(one));
    for (const lease of [undefined, "c".repeat(40)]) {
      await sweep("push", [w, SHA, "topics/card", lease], [one("ok\n"),
        [{ code: 1, out: "!\trefs\t[rejected] (non-fast-forward)\n" }], [{ code: 1, err: "! [rejected] (fetch first)\n" }], [{ code: 1, out: "[rejected] (stale info)" }]]);
    }
    await sweep("remoteHead", [w, "topics/card"], [`${SHA}\trefs/heads/topics/card\n`, "", "\n"].map(one));
    await sweep("inReflog", [w, "topics/card", SHA], [`${OTHER}\n  ${SHA}  \n`, `${OTHER}\n`, "", `${SHA}\r\n`].map(one));
    await sweep("contains", [w, SHA, OTHER], [[{ code: 0 }], [{ code: 1 }], [{ code: 1, err: "x" }]]);
    await sweep("openPullRequest", [w, "o/r", "topics/card"], [`[{"number":5,"url":"${URL5}","headRefOid":"${SHA}","baseRefOid":"${OTHER}"}]`, "[]", "not json", ""].map(one));
    await sweep("draftPullRequest", [w, "o/r", "topics/card", "board: t (card 12345678)", "a 'body'\nwith $(x)"], [
      [{ out: "[]" }, { out: `Creating pull request\n${URL5}\n` }], [{ out: `[{"number":7,"url":"${URL5}"}]` }],
      [{ out: "[]" }, { out: "no url here\n" }], [{ out: "[]" }, { out: "https://github.com/o/r/pull/0\n" }],
      [{ out: "[]" }, { code: 1, err: "GraphQL: No commits between main and topics/card" }], [{ out: "oops" }]]);
    await sweep("closePullRequest", [w, "o/r", 5, "bye 'now'"], [one("")]);
    await sweep("carryScreenshotLabel", [w, "o/r", "(card 12345678)", 5], [
      [{ out: "[]" }], [{ out: '[{"number":4,"labels":[{"name":"aggiorna-screenshot"}]}]' }, {}], [{ out: '[{"number":5,"labels":[{"name":"aggiorna-screenshot"}]}]' }],
      [{ out: '[{"number":4,"labels":[{"name":"aggiorna-screenshot"}]}]' }, { code: 1, err: "label not found" }], [{ out: "{" }]]);
    await sweep("setPullRequestTitle", [w, "o/r", 5, "new title"], [one("")]);
    await sweep("markReady", [w, "o/r", 5], [one("")]);
    for (const queue of [false, true]) await sweep("enableAutoMerge", [w, "o/r", 5, "merge task 1: t", { queue }], [one("")]);
    await sweep("disableAutoMerge", [w, "o/r", 5], [one("")]);
    const state = (s: string, checks: unknown, merge: unknown = null) => JSON.stringify({ isDraft: false, state: s, mergeCommit: merge, statusCheckRollup: checks });
    await sweep("pullRequestState", [w, "o/r", 5], [
      state("OPEN", []), state("OPEN", null), state("MERGED", [{ status: "COMPLETED", conclusion: "SUCCESS" }], { oid: SHA }),
      state("OPEN", [{ status: "IN_PROGRESS", conclusion: "" }]), state("OPEN", [{ state: "PENDING" }]), state("OPEN", [{ state: "EXPECTED" }]), state("OPEN", [{ state: "SUCCESS" }, { status: "COMPLETED", conclusion: "SKIPPED" }]),
      state("OPEN", [{ status: "COMPLETED", conclusion: "NEUTRAL" }]), state("CLOSED", [{ status: "COMPLETED", conclusion: "FAILURE" }]), state("OPEN", [{ status: "", state: "SUCCESS" }]), "nope",
    ].map(one));
    await sweep("deleteRemoteBranch", [w, "topics/card"], [one(""), [{ code: 1, err: "error: unable to delete 'x': Remote Ref Does Not Exist" }], [{ code: 1, out: "remote ref does not exist" }]]);
    await sweep("mergeState", ["o/r", 5], ['{"mergeable":"CONFLICTING"}', '{"mergeable":null}', "{}", "x", '{"mergeable":true}'].map(one));
    await sweep("rerun", ["o/r", 10], [one("")]);
    await sweep("openPullRequests", [w, "o/r"], [`[{"number":5,"url":"${URL5}","headRefName":"topics/card","headRefOid":"${SHA}","title":"t (card 12345678)","isDraft":true}]`, "[]", "["].map(one));
    await sweep("failedLog", ["o/r", 77], ["log\n(fail) x\n", ""].map(one));
    await sweep("readPrChecksNow", [w, "topics/card"], [
      JSON.stringify({ headRefOid: SHA, statusCheckRollup: [{ name: "a", status: "COMPLETED", conclusion: "SUCCESS" }] }),
      JSON.stringify({ headRefOid: SHA, statusCheckRollup: [{ context: "ci", state: "FAILURE" }] }), JSON.stringify({ statusCheckRollup: null }), "x"].map(one));
    await sweep("commitCiGreen", [w, SHA], ["completed:success\n", "completed:failure\n", ""].map(one));
    await both("commitCiGreen", ["", SHA], [{}]);
  }, 300_000);

  test("runs, jobs and branchRuns: ETag kept, 304, errors, bodies without the list", async () => {
    let n = 0;
    for (const [method, body, args] of [
      ["runs", RUN_BODY, (i: number) => [`o/r${i}`, SHA]],
      ["jobs", JOB_BODY, (i: number) => [`o/j${i}`, 10]],
      ["branchRuns", RUN_BODY, (i: number) => [`o/b${i}`, "topics/a b&c"]],
    ] as const) {
      const fresh = () => args(++n);
      const ok = { out: included("200 OK", ['Etag: W/"v1"'], body) };
      const cached = fresh();
      await both(method, cached, [ok], { label: `${method}: first read` });
      await both(method, cached, [{ code: 1, out: included("304 Not Modified", [], ""), err: "gh: HTTP 304" }], { label: `${method}: 304` });
      await both(method, cached, [{ code: 1, out: included("502 Bad Gateway", [], "{}"), err: "gh: HTTP 502" }], { label: `${method}: error after cache` });
      await both(method, cached, [{ out: included("200 OK", ['ETag: "v2"'], '{"total_count":0}') }], { label: `${method}: body without list` });
      await both(method, cached, [{ code: 1, out: included("304 Not Modified", [], "") }], { label: `${method}: 304 after a body without list` });
      await both(method, fresh(), [{ code: 1, out: included("304 Not Modified", [], ""), err: "gh: HTTP 304" }], { label: `${method}: 304 with nothing cached` });
      await both(method, fresh(), [{ out: included("200 OK", [], body) }], { label: `${method}: no ETag` });
      for (const out of ["", "junk", included("200 OK", [], "{"), included("200 OK", [], '{"jobs":{"id":1},"workflow_runs":null}'), included("200 OK", [], "null")]) await both(method, fresh(), [{ out }], { label: `${method}: odd body` });
      for (const failure of FAILURES) await both(method, fresh(), [failure], { label: `${method}: failure` });
    }
  }, 120_000);

  test("cancelRuns, local and as one batch on a remote command", async () => {
    // Which run fails is decided by its id: the calls leave together.
    const reply = `case "$3" in 2) echo nope >&2; exit 1;; 3) echo out-only; exit 2;; esac\nexit 0\n`;
    const cancel = async (ids: number[], on: typeof driver, label: string) => {
      tools.script(reply);
      const ts = await withFakes(() => port.cancelRuns!("o/r", ids));
      tools.reset();
      const rust = await on.call("port", { method: "cancelRuns", args: ["o/r", ids], home: process.cwd() });
      tally.check(label, { ids }, { result: ts.value.map(unit), calls: ts.calls.map((c) => c.join(" ")).sort() }, { result: (rust as any[]).map(unit), calls: tools.calls().map((c) => c.join(" ")).sort() });
    };
    for (const ids of [[], [1], [1, 2, 3, 4, 5, 6]]) await cancel(ids, driver, "cancelRuns: local");

    // The "node" runs the script it is given; `drop` makes it go silent after the first line.
    for (const [mode, run] of [["all", "exec sh -s"], ["drop", "sh -s | head -n 1"], ["down", "cat >/dev/null; echo 'ssh: unreachable' >&2; exit 255"]] as const) {
      const node = join(tools.root, `node-${mode}`);
      await Bun.write(node, `#!/bin/sh\n${run}\n`);
      const env = { TOPICS_GITHUB_BULK_REMOTE: JSON.stringify(["/bin/sh", node]) };
      const remote = startDriver({ ...driverEnv, ...env });
      Object.assign(process.env, env);
      try { for (const ids of [[1, 2], [1, 2, 3, 4, 5, 6]]) await cancel(ids, remote, `cancelRuns: remote ${mode}`); }
      finally { delete process.env.TOPICS_GITHUB_BULK_REMOTE; remote.stop(); }
    }
  }, 120_000);

  test("Capped against spawnCapped: codes, output, cap, left-over child, missing binary and cwd", async () => {
    const w = tools.work;
    const spawned = async (argv: string[], cwd: string, capMs: number, label: string, shape: (r: any) => unknown = (r) => r) => {
      const started = performance.now();
      const ts = await evidence.spawnCapped(argv, cwd, capMs);
      const tsMs = performance.now() - started;
      const rust = await driver.call("spawn", { argv, cwd, capMs });
      const rustMs = performance.now() - started - tsMs;
      // Both have to answer well before the child that holds them would end.
      tally.check(label, { argv, cwd, capMs }, { r: shape(ts), fast: tsMs < capMs + 8_000 }, { r: shape(rust), fast: rustMs < capMs + 8_000 });
      return [ts, rust] as const;
    };
    await spawned(["sh", "-c", "echo out; echo err >&2; exit 3"], w, 20_000, "spawn: code and output");
    await spawned(["sh", "-c", "printf 'è 🚀'; echo \"$GIT_TERMINAL_PROMPT $GH_PROMPT_DISABLED\"; pwd -P"], w, 20_000, "spawn: env, cwd, utf8");
    await spawned(["sh", "-c", "kill -9 $$"], w, 20_000, "spawn: killed by SIGKILL");
    await spawned(["sh", "-c", "kill -TERM $$"], w, 20_000, "spawn: killed by SIGTERM");
    await spawned(["sh", "-c", "read x; echo \"got:$x $?\""], w, 20_000, "spawn: stdin closed");
    const pid = (r: any) => ({ ...r, out: r.out.replace(/\d+/, "PID") });
    const capped = await spawned(["sh", "-c", "sleep 30 & echo $!; echo partial >&2; wait"], w, 1_000, "spawn: cap expired", pid);
    const held = await spawned(["sh", "-c", "echo ok; sleep 20 & echo $! >&2; exit 0"], w, 15_000, "spawn: child left on the pipe", (r) => ({ ...r, err: r.err.replace(/\d+/, "PID") }));
    await Bun.sleep(500);
    // A killed orphan stays a zombie where PID 1 does not reap (some containers): it is dead.
    const zombie = (id: number) => { try { return /^State:\s+Z/m.test(readFileSync(`/proc/${id}/status`, "utf8")); } catch { return false; } };
    const alive = (text: string) => { try { process.kill(Number(text.trim()), 0); return !zombie(Number(text.trim())); } catch { return false; } };
    tally.check("spawn: the group dies with the cap", null, alive(capped[0].out), alive(capped[1].out));
    tally.check("spawn: the left-over child dies", null, alive(held[0].err), alive(held[1].err));
    // The words of these two errors come from each runtime, and Bun says them through `nice`: codes only.
    const code = (r: any) => ({ code: r.code, out: r.out });
    const absent = await spawned(["no-such-binary-parity"], w, 20_000, "spawn: missing binary", code);
    const nowhere = await spawned(["sh", "-c", "true"], join(w, "nope"), 20_000, "spawn: missing cwd", code);
    console.log("[parity] spawn errors, Bun | Rust:", JSON.stringify([absent[0].err, absent[1].err]), JSON.stringify([nowhere[0].err, nowhere[1].err]));
  }, 120_000);

  afterAll(() => { counts["real port on fake gh and git"] = tally.count; });
  test("every comparison of the real port agrees", () => { expect(tally.report()).toEqual(clean); });
});

// ── the rate gate ───────────────────────────────────────────────────────────

type Op = { acquire?: string; name?: number; advance?: number };

async function bunGate(opts: { rate: number; burst: number; maxQueue?: number }, ops: Op[]) {
  let now = 1_000_000;
  const timers: Array<{ at: number; fn: () => void }> = [];
  const asked: number[] = [];
  const made = gate.createRateGate({ ...opts, clock: { now: () => now, later: (fn, ms) => { asked.push(ms); timers.push({ at: now + ms, fn }); } } });
  const log: unknown[] = [];
  const queued: number[] = [];
  const drain = () => new Promise((resolve) => setImmediate(resolve));
  for (const op of ops) {
    if (op.acquire) {
      void made.acquire(op.acquire as "high" | "bulk").then(() => log.push({ name: op.name, at: now }), (e: Error) => log.push({ name: op.name, at: now, error: e.message }));
      await drain();
    } else {
      const end = now + op.advance!;
      for (;;) {
        const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers.splice(timers.indexOf(due), 1);
        now = due.at;
        due.fn();
        await drain();
      }
      now = end;
    }
    queued.push(made.queued());
  }
  return { log, queued, timers: asked, rate: made.rate, burst: made.burst };
}

describe("createRateGate against RateGate", () => {
  test("release order, waits and full queue on a fake clock", async () => {
    const tally = new Tally();
    const r = seeded(5);
    const run = async (opts: { rate: number; burst: number; maxQueue?: number }, ops: Op[]) => {
      tally.check("gate", { ...opts, ops }, await bunGate(opts, ops), await driver.call("gate", { ...opts, ops }));
    };
    const many = (n: number, lane: string, from = 0): Op[] => Array.from({ length: n }, (_, i) => ({ acquire: lane, name: from + i }));
    await run({ rate: 1, burst: 3 }, [...many(5, "bulk"), ...many(3, "high", 10), { advance: 20_000 }]);
    await run({ rate: 2, burst: 1, maxQueue: 2 }, [...many(6, "high"), { advance: 600 }, ...many(2, "bulk", 10), { advance: 5_000 }]);
    for (const rate of [0, -1, 0.3, 3, 1000]) for (const burst of [0, 1, 2.7, 5]) await run({ rate, burst }, [...many(7, "high"), { advance: 30_000 }]);
    for (let i = 0; i < 500; i++) {
      let name = 0;
      const ops = Array.from({ length: 1 + r.int(40) }, (): Op => (r.chance(0.7) ? { acquire: r.pick(["high", "bulk"]), name: name++ } : { advance: r.pick([0, 1, 100, 333, 999, 1000, 1001, 2500, 10_000]) }));
      await run({ rate: r.pick([1, 2, 3, 0.7, 7, 10]), burst: r.pick([1, 2, 3, 5]), ...r.pick([{}, { maxQueue: 1 }, { maxQueue: 3 }, { maxQueue: 500 }]) }, ops);
    }
    counts["rate gate sequences"] = tally.count;
    expect(tally.report()).toEqual(clean);
  }, 180_000);
});

afterAll(() => {
  console.log("[parity] comparisons per block:", JSON.stringify(normalize(counts), null, 2));
  console.log("[parity] outcome kinds reached:", JSON.stringify(outcomeKinds));
  driver.stop();
  tools.remove();
});
