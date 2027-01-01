/**
 * Behavioural parity of the `ci` group: the Rust translation
 * (`native/server-review/src/ci`) against what the Bun services answered,
 * recorded in `ci.cases.json`: the inputs of the Bun tests of these services and
 * a set of seeded random ones, with every answer their port calls got, which are
 * given to Rust again. No call ever reaches GitHub: `gh` and `git` of the port
 * blocks are fakes.
 *
 *   cargo build --no-default-features --features ci --bin driver_ci   (in native/server-review)
 *   bun test native/server-review/parity/ci.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { recordedCases } from "../../recorded";
import { fakeTools, callList, clean, normalize, replay, same, seeded, startDriver, Tally, type Entry, type Reply } from "./ci-support";

const tools = fakeTools();
// The remote batch inherits the caller's environment, and the answers were recorded where git did not prompt.
Object.assign(process.env, { GIT_TERMINAL_PROMPT: "0", TOPICS_GITHUB_RATE: "1000", TOPICS_GITHUB_BURST: "1000", GH_CONFIG_DIR: tools.ghConfig });
delete process.env.TOPICS_GITHUB_BULK_REMOTE;
delete process.env.TOPICS_GITHUB_QUEUE_MAX;
const realPath = process.env.PATH!;
const driverEnv = { ...process.env, PATH: `${tools.bin}:${realPath}` };
const driver = startDriver(driverEnv);
const cases = recordedCases(import.meta.path, { tools: tools.root, cwd: process.cwd() });

/** An input of a pure function and what Bun answered. */
type Pure = { call: string; args: Record<string, unknown>; ts: unknown };
/** One run of a function that works through a port: its input, the port answers and what came out. */
type Effect = { label: string; sent: Record<string, unknown>; log: Entry[]; ts: any };

const counts: Record<string, number> = {};
const silence = () => { const warn = console.warn; console.warn = () => {}; return () => { console.warn = warn; }; };

async function runEffects(tally: Tally, from: Effect[]) {
  for (const effect of from) {
    const back = replay(effect.log);
    let ts: any, rust: any;
    if (effect.label === "awaitCiEvidence") {
      const { now: _now, ...answer } = await driver.call("awaitCiEvidence", effect.sent, back.remote);
      [ts, rust] = [{ ...effect.ts, calls: callList(effect.log) }, { ...answer, calls: back.asked }];
    } else {
      const answer = await driver.call(effect.label, effect.sent, back.remote);
      [ts, rust] = [{ result: effect.ts, calls: callList(effect.log) }, { result: answer, calls: back.asked }];
    }
    const extraOnly = effect.label === "reusablePullRequest" && onlyRef(ts, rust);
    tally.check(extraOnly ? "reusablePullRequest (extra fields of the listing only)" : effect.label, { ...effect.sent, portAnswers: effect.log }, ts, rust);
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

/** Compares the recorded cases of one block. */
async function block(name: string, key = `block ${name}`) {
  const tally = new Tally();
  await runPure(tally, cases.take<Pure[]>(key));
  counts[name] = tally.count;
  expect(tally.report()).toEqual(clean);
}

async function scenarios(name: string, key: string) {
  const tally = new Tally();
  await runEffects(tally, cases.take<Effect[]>(key));
  counts[name] = tally.count;
  expect(tally.report()).toEqual(clean);
}

describe("replay of the Bun tests", () => {
  test("pure functions, on the inputs of the Bun tests", () => block("pure functions from Bun tests", "bun tests, pure"), 120_000);
  test("port functions, on the scenarios of the Bun tests", () => scenarios("port scenarios from Bun tests", "bun tests, port scenarios"), 300_000);
});

describe("pure functions", () => {
  test("random runs, jobs and steps through the readers and the rows", async () => {
    await block("readers and rows on random inputs (comparisons)");
  }, 180_000);

  test("random strings, environments and argvs", () => block("strings, config and argv on random inputs"), 120_000);
});

// ── awaitCiEvidence and the other port functions, random ────────────────────

describe("awaitCiEvidence", () => {
  test("random rounds: rows, port calls, links and faults", async () => {
    const restore = silence();
    await scenarios("random awaitCiEvidence rounds", "random awaitCiEvidence");
    restore();
  }, 600_000);
});

describe("draft cleanup, supersede and zero-job rerun", () => {
  test("random inputs through closeCiDraft, supersede*, reusablePullRequest and rerunZeroJobRuns", () =>
    scenarios("draft, supersede and zero-job scenarios", "random drafts"), 300_000);
});

// ── the real port, on fake gh and git ───────────────────────────────────────

/** A call that answers nothing: Bun has no `value`, the driver writes it as null. */
const unit = (r: any) => (r?.ok && r.value == null ? { ok: true } : r);

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const URL5 = "https://github.com/o/r/pull/5";
const included = (status: string, headers: string[], body: string) => `HTTP/2.0 ${status}\r\n${headers.map((h) => `${h}\r\n`).join("")}\r\n${body}`;
const RUN_BODY = JSON.stringify({ total_count: 1, workflow_runs: [{ id: 10, head_sha: SHA, event: "pull_request", path: ".github/workflows/ci.yml", status: "completed", conclusion: null, html_url: "u", run_attempt: 2, repository: { full_name: "o/r" } }] });
const JOB_BODY = JSON.stringify({ jobs: [{ id: 1, name: "check", status: "completed", conclusion: "success", runner: { a: 1 }, steps: [{ name: "s", status: "completed", conclusion: "success", number: 1 }] }] });
const FAILURES: Reply[] = [{ code: 1, err: "boom\n" }, { code: 2, out: "only stdout  \n" }, { code: 128, err: `fatal: ${"x".repeat(600)}` }, { code: 4 }];

describe("the real port on fake gh and git", () => {
  const tally = new Tally();

  async function both(method: string, args: unknown[], replies: Reply[], how: { driver?: typeof driver; unordered?: boolean; label?: string } = {}) {
    tools.answer(...replies);
    const rust = await (how.driver ?? driver).call("port", { method, args, home: process.cwd() });
    const calls = (list: string[][]) => (how.unordered ? list.map((c) => c.join("\u0001")).sort() : list);
    tally.check(how.label ?? method, { args, replies }, cases.take(`port ${how.label ?? method}`), { result: method === "rerun" ? unit(rust) : rust, calls: calls(tools.calls()) });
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
      const rust = await on.call("port", { method: "cancelRuns", args: ["o/r", ids], home: process.cwd() });
      tally.check(label, { ids }, cases.take(label), { result: (rust as any[]).map(unit), calls: tools.calls().map((c) => c.join(" ")).sort() });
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
      const rust = await driver.call("spawn", { argv, cwd, capMs });
      const rustMs = performance.now() - started;
      // Both have to answer well before the child that holds them would end.
      tally.check(label, { argv, cwd, capMs }, cases.take(label), { r: shape(rust), fast: rustMs < capMs + 8_000 });
      return rust as { out: string; err: string };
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
    tally.check("spawn: the group dies with the cap", null, cases.take("group alive"), alive(capped.out));
    tally.check("spawn: the left-over child dies", null, cases.take("left-over alive"), alive(held.err));
    // The words of these two errors come from each runtime, and Bun says them through `nice`: codes only.
    const code = (r: any) => ({ code: r.code, out: r.out });
    await spawned(["no-such-binary-parity"], w, 20_000, "spawn: missing binary", code);
    await spawned(["sh", "-c", "true"], join(w, "nope"), 20_000, "spawn: missing cwd", code);
  }, 120_000);

  afterAll(() => { counts["real port on fake gh and git"] = tally.count; });
  test("every comparison of the real port agrees", () => { expect(tally.report()).toEqual(clean); });
});

// ── the rate gate ───────────────────────────────────────────────────────────

type Op = { acquire?: string; name?: number; advance?: number };

describe("createRateGate against RateGate", () => {
  test("release order, waits and full queue on a fake clock", async () => {
    const tally = new Tally();
    const r = seeded(5);
    const run = async (opts: { rate: number; burst: number; maxQueue?: number }, ops: Op[]) => {
      // What Bun did with a sequence is kept as its hash.
      tally.check("gate", { ...opts, ops }, cases.take("gate"), String(Bun.hash(JSON.stringify(normalize(await driver.call("gate", { ...opts, ops }))))));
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
  driver.stop();
  tools.remove();
});
