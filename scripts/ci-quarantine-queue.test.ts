/**
 * The quarantine learning from the merge queue, on the data of the 11 red groups of 26/12/2026
 * (`ci-quarantine-queue.fixture.json`: runs, failed jobs, the log lines the parsers read, the files
 * and commits of the six pull requests).
 *
 * @covers QG-CI-QUARANTINE-02
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fixture from "./ci-quarantine-queue.fixture.json";
import { emptyState, parseState, RELEASE_AFTER_GREENS, type QueueRun, type State } from "../shared/ci-quarantine.ts";
import { applyEvents, type Event } from "./ci-quarantine-rules.ts";
import { collect, reachedBy, type GroupJob, type GroupRun, type QueueSource, type Tree } from "./ci-quarantine-queue.ts";
import { judgeQueueRed, repairClosedAt } from "../server/services/ci-queue-red-hold.ts";
import { decideEjection, type EjectionDecision, type EjectionEvidence } from "../server/services/merge-queue-ejection.ts";
import { quarantineCards } from "../server/services/main-ci-watch.ts";

const WEBVIEW = "scripts/ci-webview-deps-retry.test.ts";
const RUNS = [...(fixture.runs as GroupRun[])].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id - b.id);
const PULLS = fixture.pulls as Record<string, { files: string[]; commits: string[] }>;
const JOBS = fixture.jobs as unknown as Record<string, Array<GroupJob & { status: string; steps: [] }>>;
const LOGS = fixture.logs as Record<string, string>;
const prOf = (run: GroupRun) => Number(/\/pr-(\d+)-/.exec(run.head_branch)![1]);

/** What the webview test reads, so the reach does not depend on today's checkout. */
const TREE: Tree = { files: [], read: (rel) => (rel === WEBVIEW ? 'join(import.meta.dir, "../.github/workflows/ci.yml")' : "") };

const source = (runs: GroupRun[], extra: Partial<QueueSource> = {}): QueueSource => ({
  runs: async () => runs,
  jobs: async (id) => JOBS[id] ?? [],
  log: async (id) => LOGS[id] ?? "",
  pull: async (pr) => PULLS[pr]!,
  onMain: (sha) => sha.startsWith("79acace"),
  tree: TREE,
  mainCommits: () => [],
  ...extra,
});

const NOW = new Date("2026-12-26T11:00:00Z");
const learn = async (state: State, runs: GroupRun[], extra: Partial<QueueSource> = {}, now = NOW): Promise<State> =>
  // Through JSON, as the state travels on the ci-state branch.
  parseState(JSON.stringify(applyEvents(state, await collect(state, source(runs, extra)) as Event[], { sha: "m", run: null, now, onMain: true })));

/** The board's decision on one group's ejection, with the state the learner had written. */
function eject(run: GroupRun, state: State, earlierRed: boolean, repaired: string | null = null, gate = true): Promise<EjectionDecision> {
  const pr = prOf(run);
  const evidence: EjectionEvidence = {
    run: { id: run.id, html_url: run.html_url },
    jobs: JOBS[run.id] as never,
    log: async (id) => LOGS[id] ?? "",
    pullRequest: async () => ({ ok: true, value: { touched: PULLS[pr]!.files, green: true } }),
  };
  const left = new Date(Date.parse(run.created_at) + 20 * 60_000).toISOString();
  return decideEjection({ ok: true, value: evidence }, pr, "head", "o/r", { earlierRed, enqueue: async () => ({ ok: true, value: "" }) },
    gate ? async (id) => judgeQueueRed(state, id, left, () => repaired, new Date(Date.parse(left) + 60_000)) : undefined);
}

describe("the 11 merge groups of 26/12", () => {
  test("one repair card at the second independent red group, and no approved card goes back to its agent", async () => {
    expect(RUNS).toHaveLength(11);
    let state = emptyState();
    const cardKeys = new Set<string>();
    const born: number[] = [];
    const ejected = new Set<number>();
    const sentBack: number[] = [];
    for (let i = 0; i < RUNS.length; i++) {
      const run = RUNS[i]!;
      state = await learn(state, RUNS.slice(0, i + 1));
      for (const card of quarantineCards("p", JSON.stringify(state), NOW)) {
        if (!cardKeys.has(card.fingerprint!)) born.push(run.id);
        cardKeys.add(card.fingerprint!);
      }
      const decision = await eject(run, state, ejected.has(prOf(run)));
      ejected.add(prOf(run));
      if (decision.code === "merge-queue-ejected-red") sentBack.push(prOf(run));
    }
    // 5745 (08:37) is the first clean red; 5753 alone on main (09:55) is the first group that shares
    // nothing with it. The groups in between are stacked on 5745 or hold 5756, which edits the test.
    expect(born).toEqual([51931184516]);
    expect([...cardKeys]).toEqual([`ci-queue-red:p:${WEBVIEW}`]);
    // 5756 edits the test: its red blocks it as before, both times it fell.
    expect([...new Set(sentBack)]).toEqual([5756]);

    const [card] = quarantineCards("p", JSON.stringify(state), NOW);
    expect(card!.description).toContain("Cade solo su un tipo di runner");
    expect(card!.description).toContain("solo sui runner nostri");
    expect(card!.description).toContain("topics-permanent-node-merge-2");
    expect(card!.description).toContain("Install Linux webview deps is bounded");
    // The queue red is not a quarantined file: nothing retries or spares it.
    expect(state.entries).toEqual([]);
  });

  test("without the gate the same data send approved cards back (the mutation)", async () => {
    const state = await learn(emptyState(), RUNS);
    const run = RUNS.find((r) => r.id === 51931184516)!;
    expect((await eject(run, state, true, null, false)).code).toBe("merge-queue-ejected-red");
    expect((await eject(run, state, true)).code).toBe("pull-request-waiting-ci");
  });

  test("a group the learner has not read yet is waited for, not blamed", async () => {
    const run = RUNS.find((r) => r.id === 51931184516)!;
    const before = await learn(emptyState(), RUNS.slice(0, 2));
    const decision = await eject(run, before, true);
    expect(decision.code).toBe("pull-request-waiting-ci");
    expect(decision.reason).toContain("non ha ancora letto il gruppo");
    // Past the wait the learner counts as down and the queue is judged as before.
    expect(judgeQueueRed(before, run.id, "2026-12-26T08:00:00Z", () => null, NOW)).toEqual({ kind: "none" });
    expect(judgeQueueRed(emptyState(), run.id, NOW.toISOString(), () => null, NOW)).toEqual({ kind: "none" });
  });

  test("the repair card closed: the held pull request goes back in by itself", async () => {
    const state = await learn(emptyState(), RUNS);
    const run = RUNS.find((r) => r.id === 51931184516)!;
    const decision = await eject(run, state, true, "2026-12-26T13:00:00Z");
    expect(decision.code).toBe("pull-request-waiting-ci");
    expect("note" in decision && decision.note).toContain("la cura è su main");
    // An ejection after the repair is not explained by it.
    expect(judgeQueueRed(state, run.id, "2026-12-26T14:00:00Z", () => "2026-12-26T13:00:00Z").kind).toBe("none");
  });

  test(`a repair from outside the board retires the red after ${RELEASE_AFTER_GREENS} green groups on top of it`, async () => {
    let state = await learn(emptyState(), RUNS);
    const green = (n: number): GroupRun => ({ id: n, html_url: "u", head_sha: `g${n}`, head_branch: `gh-readonly-queue/main/pr-${9000 + n}-79acace`, created_at: `2026-12-26T12:0${n}:00Z`, conclusion: "success" });
    const greens = Array.from({ length: RELEASE_AFTER_GREENS }, (_, i) => green(i + 1));
    // Green groups alone are luck: main has not changed anything the test reaches.
    expect((await learn(state, [...RUNS, ...greens])).queue).toHaveLength(1);
    const fixed = { mainCommits: () => [{ at: "2026-12-26T11:30:00.000Z", files: [".github/workflows/ci.yml"] }] };
    state = await learn(state, [...RUNS, ...greens], fixed, new Date("2026-12-26T13:00:00Z"));
    expect(state.queue).toEqual([]);
    expect(state.queueCured?.[0]?.id).toBe(WEBVIEW);
    const run = RUNS.find((r) => r.id === 51931184516)!;
    expect(judgeQueueRed(state, run.id, "2026-12-26T10:15:00Z", () => null)).toEqual({ kind: "cured", tests: [WEBVIEW] });
  });
});

describe("what counts as independent", () => {
  const seen = (id: string, members: number[], over: Partial<QueueRun> = {}): Event => ({
    kind: "group", id, pr: members[0]!, at: `2026-12-26T09:0${id}:00Z`, url: "u", green: false, members, commits: members.map((n) => `c${n}`),
    reds: [{ test: "a.test.ts", job: "unit (1)", runner: "r", runnerKind: "self-hosted", log: "L" }], reached: [], own: [], ...over,
  });
  const queued = (...events: Event[]) => applyEvents(emptyState(), events, { sha: "m", run: null, now: NOW, onMain: true }).queue;

  test("two stacked pull requests are one piece of evidence", () => {
    expect(queued(seen("1", [1]), seen("2", [2, 1]))).toEqual([]);
    // Branches stacked on each other, in different trains: they share a commit.
    expect(queued(seen("1", [1], { commits: ["x", "y"] }), seen("2", [2], { commits: ["y"] }))).toEqual([]);
    expect(queued(seen("1", [1]), seen("2", [1]))).toEqual([]);
    expect(queued(seen("1", [1]), seen("2", [2]))).toHaveLength(1);
  });

  test("a test the diff reaches is no evidence, and blocks its pull request as before", () => {
    expect(queued(seen("1", [1]), seen("2", [2], { reached: ["a.test.ts"] }))).toEqual([]);
    const state = applyEvents(emptyState(), [seen("1", [1]), seen("2", [2]), seen("3", [3], { reached: ["a.test.ts"], own: ["a.test.ts"] })], { sha: "m", run: null, now: NOW, onMain: true });
    expect(judgeQueueRed(state, 3, NOW.toISOString(), () => null, NOW)).toEqual({ kind: "none" });
    expect(judgeQueueRed(state, 1, NOW.toISOString(), () => null, NOW)).toEqual({ kind: "hold", tests: ["a.test.ts"] });
  });

  test("reach: the test itself, what it imports or names, an app change for an e2e spec", () => {
    const tree: Tree = {
      files: ["server/a.ts", "server/a.test.ts", "tests/e2e/x.spec.ts"],
      read: (f) => (f === "server/a.test.ts" ? 'import "./a";' : ""),
    };
    expect(reachedBy(["server/a.test.ts"], ["server/a.ts"], tree)).toEqual(["server/a.test.ts"]);
    expect(reachedBy(["server/a.test.ts"], ["server/a.test.ts"], tree)).toEqual(["server/a.test.ts"]);
    expect(reachedBy(["server/a.test.ts"], ["client/src/b.ts"], tree)).toEqual([]);
    expect(reachedBy(["server/a.test.ts"], ["package.json"], tree)).toEqual(["server/a.test.ts"]);
    expect(reachedBy(["tests/e2e/x.spec.ts"], ["client/src/b.ts"], tree)).toEqual(["tests/e2e/x.spec.ts"]);
    expect(reachedBy(["tests/e2e/x.spec.ts"], ["scripts/c.sh"], tree)).toEqual([]);
  });

  test("a group stacked on one the window no longer lists is no evidence", async () => {
    const run = { ...RUNS[0]!, head_branch: "gh-readonly-queue/main/pr-5745-deadbeef" };
    const [event] = await collect(emptyState(), source([run]));
    expect(event).toMatchObject({ kind: "group", members: [5745, 0], reached: expect.arrayContaining([WEBVIEW]) });
    expect(event!.kind === "group" && event!.own).not.toContain(WEBVIEW);
  });
});

test("the repair card is found by the test it names, whatever date its key keeps", () => {
  const db = new Database(":memory:");
  db.run("CREATE TABLE tasks (claude_task_id TEXT, status TEXT, completed_at TEXT)");
  db.run("INSERT INTO tasks VALUES ('ci-queue-red:p:scripts/a_b.test.ts:2026-12-01T00:00:00Z', 'done', '2026-12-26T12:00:00Z')");
  expect(repairClosedAt(db, "scripts/a_b.test.ts", "2026-12-26T09:00:00Z")).toBe("2026-12-26T12:00:00Z");
  expect(repairClosedAt(db, "scripts/a_b.test.ts", "2026-12-27T00:00:00Z")).toBeNull();
  expect(repairClosedAt(db, "scripts/axb.test.ts", "2026-12-26T09:00:00Z")).toBeNull();
});
