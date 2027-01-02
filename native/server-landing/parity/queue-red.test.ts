/**
 * A red the merge queue already knows: the 11 merge groups of 26/12/2026 as the learner reads them
 * (`scripts/ci-quarantine-queue.fixture.json`), then generated states. Rust is held to what Bun
 * answered, recorded in `queue-red.cases.json`.
 *
 *   cargo build --manifest-path native/server-landing/Cargo.toml --bin driver_github
 *   bun test ./native/server-landing/parity/queue-red.test.ts
 *
 * @covers QG-CI-QUARANTINE-02
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import fixture from "../../../scripts/ci-quarantine-queue.fixture.json";
import { applyEvents, type Event } from "../../../scripts/ci-quarantine-rules";
import { emptyState, parseState, type State } from "../../../shared/ci-quarantine";
import { recordedCases } from "../../recorded";
import { dice, startDriver } from "./github-driver";

/** The fields of the fixture read here. */
type GroupRun = { id: number; created_at: string; head_branch: string; html_url: string };
type GroupJob = { id: number; name: string };

const WEBVIEW = "scripts/ci-webview-deps-retry.test.ts";
const RUNS = [...(fixture.runs as GroupRun[])].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id - b.id);
const PULLS = fixture.pulls as Record<string, { files: string[]; commits: string[] }>;
const JOBS = fixture.jobs as unknown as Record<string, Array<GroupJob & { status: string; steps: [] }>>;
const LOGS = fixture.logs as Record<string, string>;
const cases = recordedCases(import.meta.path);
const prOf = (run: GroupRun) => Number(/\/pr-(\d+)-/.exec(run.head_branch)![1]);

let driver: ReturnType<typeof startDriver>;
beforeAll(() => { driver = startDriver(); });
afterAll(() => { driver.stop(); });

/** The verdict on one state; Rust reads it as text, as it does from the `ci-state` branch. */
async function judged(state: State, runId: number, ejectedAt: string | null, repaired: string | null, now: number, repair = false) {
  const text = JSON.stringify(state);
  const want = cases.take(`queueRed ${Bun.hash(JSON.stringify({ text, runId, ejectedAt, repaired, now, repair }))}`);
  const rust = await driver.ask({ op: "queueRed", state: text, runId, ejectedAt, repaired, now, repair });
  expect({ text, runId, ejectedAt, repaired, now, repair, ...rust }).toEqual({ text, runId, ejectedAt, repaired, now, repair, ...want });
  return want.verdict;
}

test("the 11 merge groups of 26/12: same verdict, and no approved card goes back to its agent", async () => {
  expect(RUNS).toHaveLength(11);
  let state = emptyState();
  const sentBack: number[] = [];
  const ejected = new Set<number>();
  const seen = new Set<string>();
  for (let i = 0; i < RUNS.length; i++) {
    const run = RUNS[i]!;
    const now = new Date("2026-12-26T11:00:00Z");
    state = parseState(JSON.stringify(applyEvents(state, cases.take<Event[]>(`collect ${run.id}`), { sha: "m", run: null, now, onMain: true })));
    const pr = prOf(run);
    const left = new Date(Date.parse(run.created_at) + 20 * 60_000).toISOString();
    const known = await judged(state, run.id, left, null, Date.parse(left) + 60_000);
    seen.add(known.kind);
    const retry = { earlierRed: ejected.has(pr) };
    const bun = cases.take(`ejection ${run.id}`);
    const script = {
      "gh api repos/o/r/actions/runs?event=merge_group&per_page=100&page=1": { code: 0, out: JSON.stringify({ workflow_runs: [{ id: run.id, html_url: run.html_url, head_branch: `gh-readonly-queue/main/pr-7-${"a1".repeat(20)}`, created_at: run.created_at }] }), err: "" },
      [`gh api repos/o/r/actions/runs/${run.id}/jobs?per_page=100`]: { code: 0, out: JSON.stringify({ jobs: JOBS[run.id] ?? [] }), err: "" },
      "gh api repos/o/r/pulls/7/files?per_page=100 --paginate --jq .[] | .filename, (.previous_filename // empty)": { code: 0, out: PULLS[pr]!.files.join("\n"), err: "" },
      [`gh api repos/o/r/commits/head/check-runs?per_page=100`]: { code: 0, out: JSON.stringify({ total_count: 1, check_runs: [{ status: "completed", conclusion: "success" }] }), err: "" },
      ...Object.fromEntries((JOBS[run.id] ?? []).map((j) => [`gh run view --job ${j.id} --log-failed -R o/r`, { code: 0, out: LOGS[j.id] ?? "", err: "" }])),
      enqueue: [{ ok: true, value: "" }],
    };
    const rust = await driver.ask({ op: "ejection", script, head: "head", ejectedAt: null, earlierRed: retry.earlierRed, later: false, known });
    // The driver asks as PR 7, and Bun cuts the log in another place (`github.test.ts` compares that).
    expect({ run: run.id, code: rust.decision.code }).toEqual({ run: run.id, code: bun.code });
    ejected.add(pr);
    if (rust.decision.code === "merge-queue-ejected-red") sentBack.push(pr);
  }
  expect(seen).toContain("hold");
  // 5756 edits the red test. 5699, at 10:54, also carries a red `growth` job that names no test.
  expect([...new Set(sentBack)]).toEqual([5756, 5699]);
});

test("generated states: every verdict, with the same questions to the board", async () => {
  const d = dice(7);
  const TESTS = ["t/a.test.ts", "t/b.test.ts", "t/c.test.ts"];
  const AT = ["2026-12-26T08:00:00.000Z", "2026-12-26T10:00:00Z", "2026-12-26T12:00:00.000Z", "never"];
  const seen = new Set<string>();
  for (let i = 0; i < 3000; i++) {
    const state = {
      entries: [],
      queue: d.many(2, () => ({ id: d.one(TESTS), ...(d.chance(0.9) ? { since: d.one(AT) } : {}) })),
      queueRuns: d.many(3, () => ({ id: String(d.below(4)), members: [], ...(d.chance(0.9) ? { reds: d.many(3, () => ({ test: d.one(TESTS) })) } : {}), own: d.chance(0.2) ? [d.one(TESTS)] : [], ...(d.chance(0.2) ? { unnamed: ["gates"] } : {}) })),
      queueCured: d.many(2, () => ({ id: d.one(TESTS), ...(d.chance(0.9) ? { at: d.one(AT) } : {}) })),
    } as unknown as State;
    const ejectedAt = d.one([null, ...AT]);
    const verdict = await judged(state, d.below(5), ejectedAt, d.one([null, ...AT]), Date.parse(AT[1]!) + d.one([0, 29, 30, 359, 360, 600]) * 60_000, d.chance(0.2));
    seen.add(verdict.kind);
  }
  expect([...seen].sort()).toEqual(["cured", "expired", "hold", "none", "unread"]);
});

test("an expired wait: judged as any other on both servers, and the card is told why", async () => {
  const run = RUNS.find((r) => r.id === 51931184516)!;
  const known = { kind: "expired" as const, tests: [WEBVIEW] };
  const bun = cases.take("an expired wait");
  const script = {
    "gh api repos/o/r/actions/runs?event=merge_group&per_page=100&page=1": { code: 0, out: JSON.stringify({ workflow_runs: [{ id: run.id, html_url: run.html_url, head_branch: `gh-readonly-queue/main/pr-7-${"a1".repeat(20)}`, created_at: run.created_at }] }), err: "" },
    [`gh api repos/o/r/actions/runs/${run.id}/jobs?per_page=100`]: { code: 0, out: JSON.stringify({ jobs: JOBS[run.id] }), err: "" },
    ...Object.fromEntries(JOBS[run.id]!.map((j) => [`gh run view --job ${j.id} --log-failed -R o/r`, { code: 0, out: "", err: "" }])),
  };
  const rust = await driver.ask({ op: "ejection", script, head: "head", ejectedAt: null, earlierRed: true, later: false, known });
  expect(bun.code).toBe("merge-queue-ejected-red");
  expect(rust.decision.code).toBe(bun.code);
  const late = /^La PR #7 ha aspettato oltre 6 ore la cura di [^,]+, che non è su main: l'attesa è scaduta\. /;
  expect(bun.reason).toMatch(late);
  expect(rust.decision.reason.match(late)?.[0]).toBe(bun.reason.match(late)![0]);
});
