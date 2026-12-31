/**
 * The reconciler's reviewer and the one count of the send-backs: the protocol
 * with fake doors, one run per commit, and the probe run for real on two
 * checkouts of a git repository.
 * @covers KANBAN-RECON-05, KANBAN-RECON-06
 */
import { afterAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../setup/bun-test-preload";
import { runMigrations } from "../../scripts/lib/db/db";
import { createTaskService } from "../../server/services/tasks";
import { authorModel, MAX_ROUNDS, roundVerdict, otherModel, switchCardModel, type BounceKey } from "../../server/services/bounce-rounds";
import { clearProviderHold, providerHold } from "../../server/lib/provider-hold";
import type { GitCall } from "../../server/services/branch-outside-main";
import { commitOutsideMain } from "../../server/services/branch-outside-main";
import { carriedByMain } from "../../server/services/reconciler-topics-carried";
import { parseScreensLog } from "../../server/services/reconciler-topics-e2e-screens";
import { createReviewRuns } from "../../server/services/reconciler-topics-review-runs";
import { openCheckout, readModelRun } from "../../server/services/reconciler-topics-review-doors";
import { reviewDelivery, type Checkout, type ReviewerDoors, type ReviewRequest } from "../../server/services/reconciler-topics-reviewer";

const COMMIT = "c".repeat(40);
const REQ: ReviewRequest = { title: "sum of an empty list crashes", description: "", thread: "", personPaths: [], sightDelegated: false };
const PASS_OUTPUT = " 1 pass\n 0 fail";

/** A model that says these answers in turn, each with the nonce it was given. */
function doors(answers: object[], over: Partial<ReviewerDoors> = {}, test: Checkout["test"] = async (_f, at) => (at === "base" ? { exit: 1, output: "0 pass" } : { exit: 0, output: PASS_OUTPUT })): ReviewerDoors & { prompts: string[] } {
  const prompts: string[] = [];
  let n = 0;
  let i = 0;
  return {
    prompts,
    files: async () => ["server/sum.ts"],
    diff: async () => "diff --git a/server/sum.ts b/server/sum.ts",
    screens: async () => ({ kind: "none" }),
    checkout: async () => ({ test, read: () => "export const sum = 1;", write: () => {}, dispose: async () => {} }),
    nonce: () => `n${++n}`,
    ask: async (prompt) => { prompts.push(prompt); return JSON.stringify({ nonce: `n${n}`, ...answers[i++] }); },
    ...over,
  };
}
const PROBE = { action: "probe", dir: "server", content: "import { test } from 'bun:test';" };
const OK = { action: "verdict", verdict: "ok", probe: 1, case: "the empty list sums to zero" };

describe("the verdict stands on a probe that was run", () => {
  it("passes on a probe green on the delivery and red on the base, and records both runs", async () => {
    const o = await reviewDelivery(REQ, doors([PROBE, OK]));
    expect(o.state).toBe("pass");
    expect(o.proofs.map((p) => [p.at, p.exit])).toEqual([["delivery", 0], ["base", 1]]);
  });

  it("is not a review without a run: an ok with no probe is refused until the turns run out", async () => {
    const o = await reviewDelivery(REQ, doors(Array(10).fill(OK)));
    expect(o.state).toBe("unmeasured");
  });

  it("is not a review when the probe ran no test", async () => {
    const o = await reviewDelivery(REQ, doors([PROBE, ...Array(10).fill(OK)], {}, async () => ({ exit: 0, output: " 0 pass" })));
    expect(o.state).toBe("unmeasured");
  });

  it("asks why when the probe is green without the change too", async () => {
    const d = doors([PROBE, OK, { ...OK, unchanged_case: "a refactor: the behaviour must not move" }], {}, async () => ({ exit: 0, output: PASS_OUTPUT }));
    expect((await reviewDelivery(REQ, d)).state).toBe("pass");
    expect(d.prompts).toHaveLength(3);
  });

  it("rejects red tests of the delivery without asking a model", async () => {
    const d = doors([], { files: async () => ["server/sum.test.ts"] }, async () => ({ exit: 1, output: "(fail) sum > empty [1ms]" }));
    const o = await reviewDelivery(REQ, d);
    expect(o).toMatchObject({ state: "reject", object: "server/sum.test.ts (sum > empty)" });
    expect(d.prompts).toEqual([]);
  });

  it("leaves a reserved place to a person, after reviewing the rest", async () => {
    const o = await reviewDelivery(REQ, doors([PROBE, OK], { files: async () => ["client/src/Sum.tsx"] }));
    expect(o.state).toBe("person");
    expect(o.reason).toContain("interface");
    expect((await reviewDelivery({ ...REQ, sightDelegated: true }, doors([PROBE, OK], { files: async () => ["client/src/Sum.tsx"] }))).state).toBe("pass");
    expect((await reviewDelivery({ ...REQ, sightDelegated: true }, doors([PROBE, OK], { files: async () => ["server/billing.ts"] }))).state).toBe("person");
  });
});

describe("the counts inside the log of e2e screens", () => {
  const log = [
    "2026-12-24T10:00:00.1Z   1) [chromium] › tests/e2e/board.spec.ts:12:3 › board › moves a card ────",
    "2026-12-24T10:00:01.0Z   1 failed",
    "2026-12-24T10:00:01.0Z     [chromium] › tests/e2e/board.spec.ts:12:3 › board › moves a card ",
    "2026-12-24T10:00:01.0Z   2 flaky",
    "2026-12-24T10:00:01.0Z   7 passed (1.2m)",
  ].join("\n");

  it("reads the failures a green mark hides", () => {
    expect(parseScreensLog(log)).toEqual({ kind: "counted", passed: 7, failed: 1, flaky: 2, failures: ["tests/e2e/board.spec.ts › board › moves a card"] });
    expect(parseScreensLog("Nothing to run here.").kind).toBe("none");
    expect(parseScreensLog("the runner died").kind).toBe("unreadable");
  });

  it("rejects the delivery on them, and clears nothing while they cannot be read", async () => {
    const counted = parseScreensLog(log);
    expect((await reviewDelivery(REQ, doors([], { screens: async () => counted }))).state).toBe("reject");
    expect((await reviewDelivery(REQ, doors([PROBE, OK], { screens: async () => ({ kind: "unreadable", why: "x" }) }))).state).toBe("unmeasured");
    expect((await reviewDelivery(REQ, doors([PROBE, OK], { screens: async () => ({ kind: "running" }) }))).state).toBe("unmeasured");
  });
});

describe("one reviewer per delivery", () => {
  function rig() {
    const db = new Database(":memory:");
    runMigrations(db, join(import.meta.dir, "../.."));
    const started: string[] = [];
    const gate = Promise.withResolvers<void>();
    const make = () => createReviewRuns({
      db,
      canStart: () => true,
      review: async (_card, commit) => { started.push(commit); await gate.promise; return { state: "pass", reason: "fine", proofs: [] }; },
      settle: async () => {},
    });
    return { started, gate, make };
  }

  it("starts one run for two requests on the same head, and another for a new head", async () => {
    const r = rig();
    const runs = r.make();
    runs.request("card", COMMIT);
    runs.request("card", COMMIT);
    expect(r.started).toEqual([COMMIT]);
    expect(runs.fact("card", COMMIT)).toEqual({ state: "running", commit: COMMIT });
    expect(runs.fact("card", "d".repeat(40))).toBeNull();
    r.gate.resolve();
    await runs.idle();
    runs.request("card", COMMIT);
    expect(r.started).toEqual([COMMIT]);
    expect(runs.fact("card", COMMIT)).toEqual({ state: "pass", commit: COMMIT });
  });

  it("takes up again a run a restart cut, once", () => {
    const r = rig();
    r.make().request("card", COMMIT);
    const after = r.make();
    after.pump();
    after.pump();
    expect(r.started).toEqual([COMMIT, COMMIT]);
  });
});

describe("the one count of the send-backs", () => {
  const red: BounceKey = { cause: "checks", object: "sum > empty" };

  it("changes model on the third of the same, then stops with the reason", () => {
    expect(roundVerdict([red], red)).toMatchObject({ kind: "send", switchModel: false });
    expect(roundVerdict([red, red], red)).toMatchObject({ kind: "send", switchModel: true });
    const stop = roundVerdict([red, red, red], red);
    expect(stop.kind).toBe("stop");
    expect(stop.kind === "stop" && stop.why).toContain("sum > empty");
  });

  it("stops after six in all, whatever the causes", () => {
    const prior = Array.from({ length: MAX_ROUNDS }, (_, i): BounceKey => ({ cause: "other", object: `${i}` }));
    expect(roundVerdict(prior, red).kind).toBe("stop");
  });

  it("switches to another family", () => {
    expect(otherModel("claude-opus-x")).toContain("sonnet");
    expect(otherModel("claude-sonnet-x")).toContain("opus");
  });

  it("is one count on a card of a board that is on: every sender, a new model, then a person, until a person answers", () => {
    const db = new Database(":memory:");
    runMigrations(db, join(import.meta.dir, "../.."));
    const svc = createTaskService(db);
    db.run("INSERT INTO reconciler_boards (project_id, mode, updated_at) VALUES ('p', 'on', 0)");
    const id = svc.create({ projectId: "p", text: "a card" }).id;
    const redReview = (topic: string) => db.run(
      "UPDATE tasks SET status = 'review', assigned_topic_id = ?, delivery_commit = ?, checks_commit = ?, checks_state = 'fail', checks_json = ? WHERE id = ?",
      [topic, COMMIT, COMMIT, JSON.stringify([{ name: "unit", ok: false, tail: "(fail) sum > empty [2ms]" }]), id],
    );
    const send = (by: string) => { redReview(`t-${by}`); return svc.reviewDecision({ taskId: id, by, decision: "reject", comment: "red" }); };

    expect(send("system").assignedTopicId).toBe("t-system");
    expect(send("agent:coordinator").status).toBe("in_progress");
    const third = send("system");
    // Another model, so a new session.
    expect(third.assignedTopicId).toBeNull();
    expect(third.model).toContain("opus");
    const fourth = send("agent:coordinator");
    expect(fourth.status).toBe("review");
    expect(fourth.description).toContain("sum > empty");
    expect(send("system").description!.match(/aspetta:/g)).toHaveLength(1);

    svc.addComment({ taskId: id, author: "user", content: "try the other parser" });
    expect(send("user").status).toBe("in_progress");
    expect(send("system").status).toBe("in_progress");
  });
});

describe("the probe runs on the delivery and on its base", () => {
  const repo = mkdtempSync(join(tmpdir(), "reviewer-repo-"));
  afterAll(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, env: gitEnv() }).stdout.toString().trim();

  it("finds the reported case still broken although the delivery's own test is green", async () => {
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "sum.ts"), "export const sum = (n: number[]) => n.reduce((a, b) => a + b);\n");
    git("add", "-A"); git("commit", "-qm", "base");
    git("checkout", "-qb", "topics/fix");
    // The "cure" covers a one-item list and leaves the empty list, the reported case, as it was.
    writeFileSync(join(repo, "sum.ts"), "export const sum = (n: number[]) => (n.length === 1 ? n[0]! : n.reduce((a, b) => a + b));\n");
    writeFileSync(join(repo, "sum.test.ts"), "import { expect, test } from 'bun:test';\nimport { sum } from './sum';\ntest('one', () => expect(sum([2])).toBe(2));\n");
    git("add", "-A"); git("commit", "-qm", "fix");

    const checkout = await openCheckout(repo, "reviewer-test-card", git("rev-parse", "HEAD"));
    if ("why" in checkout) throw new Error(checkout.why);
    try {
      expect((await checkout.test("sum.test.ts", "delivery"))!.exit).toBe(0);
      checkout.write("zz-review-probe-1.test.ts", "import { expect, test } from 'bun:test';\nimport { sum } from './sum';\ntest('empty', () => expect(sum([])).toBe(0));\n");
      expect((await checkout.test("zz-review-probe-1.test.ts", "delivery"))!.exit).not.toBe(0);
      expect((await checkout.test("zz-review-probe-1.test.ts", "base"))!.exit).not.toBe(0);
      expect(checkout.read("../outside")).toBeNull();
    } finally { await checkout.dispose(); }
  }, 60_000);
});

describe("a throwaway checkout", () => {
  const repo = mkdtempSync(join(tmpdir(), "reviewer-client-"));
  afterAll(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, env: gitEnv() }).stdout.toString().trim();

  it("runs a client test that needs the client's own packages", async () => {
    git("init", "-q", "-b", "main");
    mkdirSync(join(repo, "client", "src"), { recursive: true });
    writeFileSync(join(repo, ".gitignore"), "node_modules\n");
    writeFileSync(join(repo, "client", "src", "view.test.ts"), "import { expect, test } from 'bun:test';\nimport { name } from 'only-in-client';\ntest('view', () => expect(name).toBe('client'));\n");
    git("add", "-A"); git("commit", "-qm", "base");
    mkdirSync(join(repo, "node_modules"), { recursive: true });
    mkdirSync(join(repo, "client", "node_modules", "only-in-client"), { recursive: true });
    writeFileSync(join(repo, "client", "node_modules", "only-in-client", "index.js"), "export const name = 'client';\n");

    const checkout = await openCheckout(repo, "reviewer-client-card", git("rev-parse", "HEAD"));
    if ("why" in checkout) throw new Error(checkout.why);
    try {
      const run = await checkout.test("client/src/view.test.ts", "delivery");
      expect(run!.output).toContain("1 pass");
      expect(run!.exit).toBe(0);
    } finally { await checkout.dispose(); }
  }, 60_000);
});

describe("a spent model quota", () => {
  const WALL = "You've hit your limit · resets 3pm (UTC)";

  it("is read from a failed run and holds the plan, never from a good answer that quotes it", () => {
    try {
      expect(readModelRun({ stdout: JSON.stringify({ result: WALL }), exitCode: 0 })).not.toBeNull();
      expect(providerHold()).toBeNull();
      expect(readModelRun({ stdout: JSON.stringify({ is_error: true, result: WALL }), exitCode: 1 })).toBeNull();
      expect(providerHold()).not.toBeNull();
    } finally { clearProviderHold(); }
  });

  it("keeps a run it cut in the queue, not as an attempt that failed", async () => {
    const db = new Database(":memory:");
    runMigrations(db, join(import.meta.dir, "../.."));
    let spent = false;
    let started = 0;
    const runs = createReviewRuns({
      db,
      canStart: () => !spent,
      quotaSpent: () => spent,
      review: async () => { started += 1; if (started === 1) { spent = true; return { state: "unmeasured", reason: "no answer", proofs: [] }; } return { state: "pass", reason: "fine", proofs: [] }; },
      settle: async () => {},
    });
    runs.request("card", COMMIT);
    await runs.idle();
    expect(runs.fact("card", COMMIT)).toEqual({ state: "running", commit: COMMIT });
    spent = false;
    runs.pump();
    await runs.idle();
    expect(runs.fact("card", COMMIT)).toEqual({ state: "pass", commit: COMMIT });
  });
});

describe("the model the author runs on", () => {
  it("is the session's when the card is on auto, so the switch leaves it", () => {
    const db = new Database(":memory:");
    db.run("PRAGMA foreign_keys = OFF");
    runMigrations(db, join(import.meta.dir, "../.."));
    const id = createTaskService(db).create({ projectId: "p", text: "a card" }).id;
    db.run("INSERT INTO topics (id, name, slug, session_key, model, created_at, updated_at) VALUES ('t', 't', 't', 's', 'claude-opus-x', '', '')");
    db.run("UPDATE tasks SET assigned_topic_id = 't' WHERE id = ?", [id]);
    expect(authorModel(db, id)).toBe("claude-opus-x");
    expect(switchCardModel(db, id)).toContain("sonnet");
  });
});

describe("a delivery another pull request brought to main", () => {
  const repo = mkdtempSync(join(tmpdir(), "reviewer-carried-"));
  afterAll(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, env: gitEnv() }).stdout.toString().trim();
  const commit = (file: string, content: string, message: string) => { writeFileSync(join(repo, file), content); git("add", "-A"); git("commit", "-qm", message); return git("rev-parse", "HEAD"); };

  let delivered = "";
  let groupBody = "| #12 | the fix |";
  let groupCommits: string[] = [];
  /** git for real, GitHub by hand: pull request 12 is the card's, 20 is the group. */
  const run: GitCall = async (argv, cwd) => {
    const answer = (out: unknown) => ({ code: 0, out: typeof out === "string" ? out : JSON.stringify(out), err: "" });
    if (argv[0] === "gh") {
      if (argv.includes("--head")) return answer(argv.includes("merged") ? [] : [{ number: 12 }]);
      if (argv[1] === "api") return answer(groupCommits.join("\n"));
      return answer([{ number: 20, body: groupBody }]);
    }
    const r = Bun.spawnSync(argv, { cwd, env: gitEnv() });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };

  it("is in main when merging it changes nothing, also after main moved on elsewhere", async () => {
    git("init", "-q", "-b", "main");
    commit("a.txt", "one\n", "base");
    git("checkout", "-qb", "topics/fix");
    delivered = commit("a.txt", "two\n", "fix");
    git("checkout", "-q", "main");
    expect(await carriedByMain(run, repo, delivered, "topics/fix", "main")).toBe(false);
    commit("a.txt", "two\n", "a group, squashed");
    commit("b.txt", "other\n", "later work");
    expect(await carriedByMain(run, repo, delivered, "topics/fix", "main")).toBe(true);
    expect(await commitOutsideMain(run, repo, "topics/fix", delivered, "main", (sha) => carriedByMain(run, repo, sha, "topics/fix", "main"))).toBeNull();
  });

  it("on a conflict needs a merged pull request that names it by number and holds the delivered commit", async () => {
    commit("a.txt", "three\n", "main rewrites the same line");
    const ask = () => carriedByMain(run, repo, delivered, "topics/fix", "main");
    groupCommits = [delivered];
    expect(await ask()).toBe(true);
    groupBody = "| #123 | something else |";
    expect(await ask()).toBe(false);
    groupBody = "| #12 | the fix |";
    groupCommits = ["f".repeat(40)];
    expect(await ask()).toBe(false);
  });
});
