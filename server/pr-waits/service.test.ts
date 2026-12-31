import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "fs";
import { join } from "path";
import { createPrWaits, ghPrReader, type PrSnapshot, type PrWakeTarget } from "./service";

// @covers PRWAIT-01
const sql = readFileSync(join(import.meta.dir, "../../runtime/db/migrations/20261221182438-pr-waits.sql"), "utf8");
const snap = (o: Partial<PrSnapshot>): PrSnapshot => ({ state: "OPEN", mergeCommit: null, inMergeQueue: false, queueState: null, queuePosition: null, ejectedReason: null, checks: "PENDING", ...o });

function setup(initial: PrSnapshot) {
  const db = new Database(":memory:");
  db.exec(sql);
  let current = initial;
  let t = Date.parse("2026-12-21T10:00:00Z");
  const wakes: PrWakeTarget[] = [];
  let modelTurns = 0;
  const waits = createPrWaits({
    db, now: () => new Date(t), chatOpen: () => true,
    read: async () => ({ ok: true, value: current }),
    // A wake is the only way a turn can start: the counter counts the turns the model would run.
    wakeChat: async (target) => { wakes.push(target); modelTurns++; return "done"; },
  });
  return { db, waits, wakes, turns: () => modelTurns, set: (s: PrSnapshot) => { current = s; }, tick: (ms: number) => { t += ms; } };
}
const mk = (w: ReturnType<typeof setup>, until = "merged") =>
  w.waits.create({ sessionKey: "chat-1", repo: "o/r", prNumber: 7, until, expiresAt: "2026-12-21T12:00:00Z" });

describe("pr waits", () => {
  test("a PR going QUEUED to MERGED wakes the chat exactly once, with zero turns before", async () => {
    const w = setup(snap({ inMergeQueue: true, queueState: "QUEUED", queuePosition: 2 }));
    const wait = mk(w);
    for (let i = 0; i < 5; i++) { await w.waits.sweep(); w.tick(30_000); }
    expect(w.turns()).toBe(0);
    expect(w.waits.get(wait.id)?.lastSeen).toContain("QUEUED");
    w.set(snap({ state: "MERGED", mergeCommit: "abcdef0123456789" }));
    await w.waits.sweep();
    await w.waits.sweep();
    await w.waits.sweep();
    expect(w.wakes.length).toBe(1);
    expect(w.wakes[0]!.ownerId).toBe("chat-1");
    expect(w.wakes[0]!.wakeText).toContain("merged");
    expect(w.wakes[0]!.wakeText).toContain("abcdef012345");
    expect(w.waits.get(wait.id)?.wakeState).toBe("delivered");
  });

  test("dequeued wakes with the queue's last state", async () => {
    const w = setup(snap({ inMergeQueue: true, queueState: "QUEUED" }));
    mk(w, "dequeued");
    await w.waits.sweep();
    expect(w.wakes.length).toBe(0);
    w.set(snap({ ejectedReason: "FAILED_CHECKS" }));
    await w.waits.sweep();
    expect(w.wakes.length).toBe(1);
    expect(w.wakes[0]!.wakeText).toContain("dequeued");
    expect(w.wakes[0]!.wakeText).toContain("FAILED_CHECKS");
  });

  test("checks_done waits for a final rollup", async () => {
    const w = setup(snap({ checks: "PENDING" }));
    mk(w, "checks_done");
    await w.waits.sweep();
    expect(w.wakes.length).toBe(0);
    w.set(snap({ checks: "FAILURE" }));
    await w.waits.sweep();
    expect(w.wakes.length).toBe(1);
    expect(w.wakes[0]!.wakeText).toContain("FAILURE");
  });

  test("the deadline wakes once with the last state seen", async () => {
    const w = setup(snap({}));
    mk(w);
    await w.waits.sweep();
    w.tick(3 * 3_600_000);
    await w.waits.sweep();
    await w.waits.sweep();
    expect(w.wakes.length).toBe(1);
    expect(w.wakes[0]!.wakeText).toContain("deadline");
  });

  test("a cancelled wait never wakes", async () => {
    const w = setup(snap({ state: "MERGED" }));
    const wait = mk(w);
    expect(w.waits.cancel(wait.id)).toBe(true);
    await w.waits.sweep();
    expect(w.wakes.length).toBe(0);
  });

  test("a busy chat keeps the wake owed, and it is delivered once afterwards", async () => {
    const db = new Database(":memory:"); db.exec(sql);
    let verdict: "retry" | "done" = "retry"; let calls = 0;
    const waits = createPrWaits({
      db, chatOpen: () => true, now: () => new Date("2026-12-21T10:00:00Z"),
      read: async () => ({ ok: true, value: snap({ state: "MERGED" }) }),
      wakeChat: async () => { calls++; return verdict; },
    });
    waits.create({ sessionKey: "c", repo: "o/r", prNumber: 1, until: "merged", expiresAt: "2026-12-21T12:00:00Z" });
    await waits.sweep(); await waits.sweep();
    verdict = "done";
    await waits.sweep(); await waits.sweep();
    expect(calls).toBe(3);
  });

  test("refuses a bad repo, number, until or deadline", () => {
    const w = setup(snap({}));
    const base = { sessionKey: "c", repo: "o/r", prNumber: 1, until: "merged", expiresAt: "2026-12-21T12:00:00Z" };
    expect(() => w.waits.create({ ...base, repo: "x" })).toThrow();
    expect(() => w.waits.create({ ...base, prNumber: 0 })).toThrow();
    expect(() => w.waits.create({ ...base, until: "soon" })).toThrow();
    expect(() => w.waits.create({ ...base, expiresAt: "2026-12-21T09:00:00Z" })).toThrow();
  });
});

// REST answers GitHub gave for PR 5118, the one the defect was seen on (captured with `gh api`, without people and repository objects).
const REPO_PATH = "repos/armonia/topics-app";
type Answers = Record<string, any>;
const sample = (): Answers => JSON.parse(readFileSync(join(import.meta.dir, "fixtures/pr-5118.rest.json"), "utf8"));
const SHA = "db75ed71157d21bbe1e80f021750dafa299bdc5b";
const CHECKS = `${REPO_PATH}/commits/${SHA}/check-runs?per_page=100&page=1`;
const checkRun = (a: Answers, name: string) => a[CHECKS].check_runs.find((c: { name: string }) => c.name === name);

/**
 * A wait fed by the production reader, so what is tested goes from GitHub's answers to the wake text.
 * The GraphQL answer (state and rollup) is written here; every REST answer is looked up by path.
 */
function setupGh(until: "merged" | "dequeued" | "checks_done", answers: Answers, { state = "OPEN", rollup = "FAILURE" } = {}) {
  const db = new Database(":memory:");
  db.exec(sql);
  const wakes: PrWakeTarget[] = [];
  const paths: string[] = [];
  const read = ghPrReader(async (argv) => {
    if (argv[2] === "graphql") {
      const pr = { state, mergeCommit: state === "MERGED" ? { oid: "7a8a0983e7dc63f600c817da6cbe316b6c4c1105" } : null, commits: { nodes: [{ commit: { statusCheckRollup: { state: rollup } } }] } };
      return { code: 0, out: JSON.stringify({ data: { repository: { pullRequest: pr } } }), err: "" };
    }
    const path = argv[3]!;
    paths.push(path);
    if (!(path in answers)) return { code: 1, out: "HTTP/2.0 502 Bad Gateway\n\n{}", err: "gh: Bad Gateway (HTTP 502)" };
    return { code: 0, out: `HTTP/2.0 200 OK\n\n${JSON.stringify(answers[path])}`, err: "" };
  });
  const waits = createPrWaits({ db, read, chatOpen: () => true, now: () => new Date("2026-12-21T10:00:00Z"), wakeChat: async (t) => { wakes.push(t); return "done"; } });
  waits.create({ sessionKey: "c", repo: "armonia/topics-app", prNumber: 5118, until, expiresAt: "2026-12-21T12:00:00Z" });
  return { waits, text: () => wakes[0]?.wakeText ?? null, paths };
}

describe("pr waits: the checks of the head commit", () => {
  test("PR 5118 merged: the required check is green, so no FAILURE, and the cancelled one is named", async () => {
    const w = setupGh("merged", sample(), { state: "MERGED" });
    await w.waits.sweep();
    expect(w.text()).toContain("checks SUCCESS; cancelled, not required: smoke (macos-latest)");
    expect(w.text()).not.toContain("FAILURE");
  });

  test("checks_done on the same head commit says SUCCESS", async () => {
    const w = setupGh("checks_done", sample());
    await w.waits.sweep();
    expect(w.text()).toContain("checks done (SUCCESS)");
    expect(w.text()).toContain("cancelled, not required: smoke (macos-latest)");
    expect(w.text()).not.toContain("FAILURE");
  });

  test("a failed required check is a FAILURE and is named", async () => {
    const a = sample();
    checkRun(a, "verdict").conclusion = "failure";
    const w = setupGh("checks_done", a);
    await w.waits.sweep();
    expect(w.text()).toContain("checks done (FAILURE)");
    expect(w.text()).toContain("failed, required: verdict; cancelled, not required: smoke (macos-latest)");
  });

  test("a check still queued or running keeps the wait open", async () => {
    for (const status of ["queued", "in_progress"]) {
      const a = sample();
      Object.assign(checkRun(a, "unit"), { status, conclusion: null });
      const w = setupGh("checks_done", a);
      await w.waits.sweep();
      expect(w.text()).toBeNull();
    }
  });

  test("a required check that has not reported keeps the wait open", async () => {
    const a = sample();
    a[CHECKS].check_runs = a[CHECKS].check_runs.filter((c: { name: string }) => c.name !== "verdict");
    const w = setupGh("checks_done", a);
    await w.waits.sweep();
    expect(w.text()).toBeNull();
  });

  test("a check required by classic branch protection counts as required", async () => {
    const a = sample();
    a[`${REPO_PATH}/rules/branches/main`] = [];
    a[`${REPO_PATH}/branches/main`].protection.required_status_checks.contexts = ["verdict"];
    checkRun(a, "verdict").conclusion = "failure";
    const w = setupGh("checks_done", a);
    await w.waits.sweep();
    expect(w.text()).toContain("failed, required: verdict");
  });

  test("with no required check, every check counts", async () => {
    const a = sample();
    a[`${REPO_PATH}/rules/branches/main`] = [];
    const w = setupGh("checks_done", a);
    await w.waits.sweep();
    expect(w.text()).toContain("checks done (CANCELLED)");
  });

  test("only the latest run of a check counts", async () => {
    const a = sample();
    // The sample holds two "overlap" runs of the same workflow: turn the older one red.
    const [older] = a[CHECKS].check_runs.filter((c: { name: string }) => c.name === "overlap").sort((x: { id: number }, y: { id: number }) => x.id - y.id);
    older.conclusion = "failure";
    const w = setupGh("checks_done", a);
    await w.waits.sweep();
    expect(w.text()).not.toContain("overlap");
  });

  test("reads every page of checks", async () => {
    const a = sample();
    const smoke = checkRun(a, "smoke (macos-latest)");
    a[CHECKS].check_runs = Array.from({ length: 100 }, () => checkRun(a, "verdict"));
    a[CHECKS.replace(/page=1$/, "page=2")] = { check_runs: [smoke] };
    const w = setupGh("checks_done", a);
    await w.waits.sweep();
    expect(w.text()).toContain("cancelled, not required: smoke (macos-latest)");
  });

  test("a commit status that failed is named", async () => {
    const a = sample();
    a[`${REPO_PATH}/commits/${SHA}/status?per_page=100&page=1`].statuses[0].state = "failure";
    const w = setupGh("checks_done", a);
    await w.waits.sweep();
    expect(w.text()).toContain("failed, not required: pr-overlap/req-id");
  });

  test("unreadable checks never hide a merge, and never end a checks_done wait", async () => {
    const merged = setupGh("merged", {}, { state: "MERGED" });
    await merged.waits.sweep();
    expect(merged.text()).toContain("merged");
    expect(merged.text()).toContain("checks UNKNOWN; checks unreadable:");
    const open = setupGh("checks_done", {});
    await open.waits.sweep();
    expect(open.text()).toBeNull();
  });

  test("a green or still pending rollup costs no REST call", async () => {
    for (const rollup of ["SUCCESS", "PENDING"]) {
      const w = setupGh("checks_done", sample(), { rollup });
      await w.waits.sweep();
      expect(w.paths).toEqual([]);
    }
  });
});

// One chat, one pull request, one event: one wait. On 26/12 a chat showed «PR #5615» twice and was due two wakes.
describe("the same wait asked again", () => {
  test("renews the deadline of the open one and wakes once", async () => {
    const w = setup(snap({}));
    const first = mk(w);
    w.tick(60_000);
    const again = w.waits.create({ sessionKey: "chat-1", repo: "O/R", prNumber: 7, until: "merged", expiresAt: "2026-12-21T15:00:00Z" });
    expect(again.id).toBe(first.id);
    expect(again.expiresAt).toBe("2026-12-21T15:00:00.000Z");
    w.set(snap({ state: "MERGED", mergeCommit: "abcdef0123456789" }));
    await w.waits.sweep();
    expect(w.wakes.length).toBe(1);
  });

  test("another event of the same pull request is another wait", () => {
    const w = setup(snap({}));
    expect(mk(w, "checks_done").id).not.toBe(mk(w, "merged").id);
  });

  test("two rows already open become one at the next round, with the longer deadline, and wake once", async () => {
    const w = setup(snap({}));
    const row = (id: string, expiresAt: string, createdAt: string) => w.db.query(
      "INSERT INTO pr_waits (id, session_key, repo, pr_number, until_event, expires_at, created_at) VALUES (?, 'chat-1', 'o/r', 7, 'merged', ?, ?)",
    ).run(id, expiresAt, createdAt);
    row("old", "2026-12-21T18:00:00.000Z", "2026-12-21T08:00:00.000Z");
    row("new", "2026-12-21T12:00:00.000Z", "2026-12-21T09:00:00.000Z");
    await w.waits.sweep();
    expect(w.waits.get("old")).toMatchObject({ state: "open", expiresAt: "2026-12-21T18:00:00.000Z" });
    expect(w.waits.get("new")?.state).toBe("cancelled");
    w.set(snap({ state: "MERGED", mergeCommit: "abcdef0123456789" }));
    await w.waits.sweep();
    expect(w.wakes.map((x) => x.id)).toEqual(["old"]);
  });
});
