/**
 * A delivery made by a node, already on main, that an independent reviewer said «unire» about.  @covers LAND-35
 *
 * 29/12, card 21d51c9f: the node's branch had no file differing from main (the work was merged by another pull
 * request). Each «unire» was followed by the «nothing to land» note and then by another review of the same commit, for
 * ever: with no checkout on this machine the emptiness read as unknown, and the automatic land never closes.
 */
import { test, expect, describe } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createTasksRouter } from "./tasks";
import { alreadyLandedProof } from "./tasks-land-proof";
import { createTaskService } from "../services/tasks";
import { writeWorkflowRules } from "../services/board-workflow";
import { createTaskAutoMerge } from "../services/task-automerge";
import { UNIT_CI_CHECK } from "../../shared/board-contract";
import { freshDb, makeCtx, call } from "./tasks-test-support";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const BRANCH = "topics/node-work";

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: gitEnv() });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

/**
 * How the node's work reached main: squashed (then maybe edited or reverted), or merged with a real merge commit
 * (then maybe reverted, whole or in part). `two-commits` delivers two edits of the same file.
 */
type History = "squashed" | "rewritten" | "reverted" | "squash-reverted" | "two-commits-reverted" | "partly-reverted" | "merged";

const WORK = ["node work", "1", "2", "3", "4", "5", "6", "7", "8", "more node work"].join("\n") + "\n";

function nodeBranchOnMain(history: History) {
  const root = mkdtempSync(join(tmpdir(), "land-empty-verdict-"));
  const repo = join(root, "repo");
  git(root, "init", "-q", "-b", "main", repo);
  git(repo, "config", "user.email", "t@t.t");
  git(repo, "config", "user.name", "t");
  const commit = (file: string, text: string, message: string) => {
    writeFileSync(join(repo, file), text);
    git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", message);
  };
  const twoEdits = history === "two-commits-reverted" || history === "partly-reverted";
  commit("base.txt", "base\n", "base");
  git(repo, "switch", "-q", "-c", BRANCH);
  if (twoEdits) commit("work.txt", "node work\n", "the node's first commit");
  commit("work.txt", twoEdits ? WORK : "node work\n", "the node's work");
  const delivered = git(repo, "rev-parse", "HEAD");
  git(repo, "switch", "-q", "main");
  if (history === "squashed" || history === "rewritten" || history === "squash-reverted") {
    git(repo, "merge", "-q", "--squash", BRANCH);
    git(repo, "commit", "-q", "-m", "another pull request (#6262)");
  } else {
    git(repo, "merge", "-q", "--no-ff", BRANCH, "-m", "merge the node's work");
  }
  if (history === "reverted" || history === "two-commits-reverted") git(repo, "revert", "--no-edit", "-m", "1", "HEAD");
  if (history === "squash-reverted") git(repo, "revert", "--no-edit", "HEAD");
  // By hand, not with `git revert`: only the branch's last edit is taken back.
  if (history === "partly-reverted") commit("work.txt", WORK.replace("more node work\n", ""), "take one part back");
  if (history === "rewritten") commit("work.txt", "node work\nmain added a line\n", "main edits the same file");
  return { root, repo, delivered };
}

/** `origin`: the repo publishes to one; `realOnMain`: the hourly pass asks the server's own question of main. */
async function judgedCard(o: { history: History; ciPhase?: boolean; proofs?: boolean; origin?: boolean; realOnMain?: boolean; unjudged?: boolean }) {
  const { root, repo, delivered } = nodeBranchOnMain(o.history);
  const origin = join(root, "origin.git");
  if (o.origin) {
    git(root, "clone", "-q", "--bare", repo, origin);
    git(repo, "remote", "add", "origin", origin);
    git(repo, "fetch", "-q", "origin");
  }
  const db = freshDb();
  const svc = createTaskService(db);
  let reviews = 0;
  // The CI phase's measure waits for the test to let it through.
  let release = () => {};
  const measured = new Promise<void>((r) => { release = r; });
  let auto: { tryAutoLand: (projectId: string, taskId: string) => Promise<unknown>; sweepAutoLand: () => Promise<number> } | null = null;
  const router = createTasksRouter(makeCtx(db, []), undefined, {
    // A node's delivery: no worktree of the card on this machine.
    taskCheckoutRef: async () => null,
    integrationRepo: async () => repo,
    deliveryFiles: async () => ["work.txt"],
    deliveryReferenced: async () => [],
    liveTurnCount: () => 0,
    autoLandPollMs: 5,
    reviewCiRun: async () => ({ code: 1, out: "" }),
    ...(o.ciPhase && {
      integrationMeasure: async (_p: string, ids: string[]) => { await measured; return { measured: ids, conflicts: [], verdict: "pass" }; },
      integrationCollectMs: 1,
    }),
    // The real proof of "already on main", as the server wires it; off where a test is about what comes after it.
    alreadyLandedProof: o.proofs ? alreadyLandedProof : async () => null,
    stampLanding: async () => undefined,
    scheduledReviewDoors: {
      inspect: async () => ({ kind: "green", tested: [] }),
      sense: async () => { reviews++; return { kind: "person", why: "asked again" }; },
      falseMainClaims: async () => [],
      ...(!o.realOnMain && { onMain: async () => false }),
    },
    onAutoLand: (api: NonNullable<typeof auto>) => { auto = api; },
    autoMerge: createTaskAutoMerge({
      resolveTaskMerge: () => null,
      declaredDelivery: () => ({ repoPath: repo, branch: BRANCH, ownRefs: [BRANCH] }),
      // GitHub says the squash was a merged pull request headed by the delivered commit.
      pullRequestFor: async () => ({
        ok: true,
        value: o.proofs && o.history.startsWith("squash")
          ? { state: "MERGED", headRefOid: delivered, intoDefault: true } as never
          : null,
      }),
    }),
  } as Parameters<typeof createTasksRouter>[2]);
  db.run("INSERT INTO topics (id) VALUES ('top-author')");
  const t = await (await call(router, "POST", "/api/boards/pX/tasks", { text: "card" }))!.json();
  const check = o.ciPhase ? { name: "unit", cmd: UNIT_CI_CHECK.cmd } : { name: "ok", cmd: "true" };
  db.run("CREATE TABLE IF NOT EXISTS board_workflow_rules (scope TEXT PRIMARY KEY, ci_phase INTEGER, person_paths TEXT, scheduled_review_minutes INTEGER, reviewer_models TEXT, updated_at TEXT NOT NULL)");
  if (o.ciPhase) writeWorkflowRules(db, "*", { ciPhase: "before" }, new Date().toISOString());
  svc.updateBoardSettings(t.projectId, { dispatchAutoMerge: true, delegateSightOk: true, reviewChecks: [check] });
  const bar = JSON.stringify([{ ...check, ok: true, code: 0, ms: 1, timedOut: false }]);
  const reviewAt = new Date(Date.now() - 3_600_000).toISOString();
  db.prepare(
    "UPDATE tasks SET assigned_topic_id='top-author', status='review', delivery_branch=?, delivery_commit=?, checks_state='pass', checks_commit=?, checks_json=?, review_at=? WHERE id = ?",
  ).run(BRANCH, delivered, delivered, bar, reviewAt, t.id);
  const say = (verdict: string) => svc.addComment({ taskId: t.id, author: "agent:reviewer-session", content: `Verdetto: ${verdict}. Prove: bun test work.test.ts` });
  if (!o.unjudged) say("unire");
  const read = () => svc.get(t.id)!;
  const land = async () => {
    await auto!.tryAutoLand(t.projectId, t.id);
    for (let i = 0; i < 60; i++) {
      await Bun.sleep(50);
      if (read().task.status === "done" || read().comments.some((c) => c.content.startsWith("Niente da atterrare") || c.content.startsWith("Land in attesa"))) break;
    }
  };
  // The hourly review turned on after the verdict, and the card long enough in review to be due.
  const sweepWithReview = async () => {
    writeWorkflowRules(db, "*", { scheduledReviewMinutes: 10 }, new Date().toISOString());
    await auto!.sweepAutoLand();
    await Bun.sleep(300);
  };
  // A later round of the node, recorded while the card is still in review.
  const deliverAgain = () => {
    git(repo, "switch", "-q", BRANCH);
    git(repo, "commit", "-q", "--allow-empty", "-m", "a later round");
    const commit = git(repo, "rev-parse", "HEAD");
    git(repo, "switch", "-q", "main");
    svc.recordDelivery({ taskId: t.id, branch: BRANCH, commit, stat: null });
    db.prepare("UPDATE tasks SET checks_commit = ?, checks_state = 'pass' WHERE id = ?").run(commit, t.id);
  };
  const landIntent = () => read().task.landIntent;
  const ask = (question: string | null) => { db.run("UPDATE tasks SET human_ask = ? WHERE id = ?", [question, t.id]); };
  // A person's «Landa», on a board with no CI phase.
  const personLands = async () => {
    await call(router, "POST", `/api/boards/pX/tasks/${t.id}/land`, {});
    for (let i = 0; i < 60; i++) {
      await Bun.sleep(50);
      if (read().task.status === "done" || read().comments.some((c) => c.content.startsWith("Land in attesa"))) break;
    }
  };
  const sweep = async () => { await auto!.sweepAutoLand(); await Bun.sleep(600); };
  const originDown = () => git(repo, "remote", "set-url", "origin", join(root, "gone.git"));
  const originBack = () => git(repo, "remote", "set-url", "origin", origin);
  return { ask, land, personLands, sweep, originDown, originBack, read, say, release: () => release(), landIntent, deliverAgain, sweepWithReview, reviews: () => reviews, done: () => rmSync(root, { recursive: true, force: true }) };
}

describe("an empty node delivery with a reviewer's verdict", () => {
  test("verified empty against main and «unire» → done with the note, and no second review", async () => {
    const card = await judgedCard({ history: "squashed" });
    try {
      await card.land();
      const after = card.read();
      expect(after.task.status).toBe("done");
      expect(after.comments.map((c) => c.content).join("\n")).toContain("Niente da fondere");
      await card.sweepWithReview();
      expect(card.reviews()).toBe(0);
    } finally { card.done(); }
  }, 30_000);

  test("emptiness not verifiable → stays in review, and the judged commit gets no second review", async () => {
    const card = await judgedCard({ history: "rewritten" });
    try {
      await card.land();
      expect(card.read().task.status).toBe("review");
      expect(card.read().comments.some((c) => c.content.startsWith("Niente da atterrare"))).toBe(true);
      await card.sweepWithReview();
      expect(card.read().task.status).toBe("review");
      expect(card.reviews()).toBe(0);
    } finally { card.done(); }
  }, 30_000);

  test("merged and then reverted → still an ancestor of main, stays in review", async () => {
    const card = await judgedCard({ history: "reverted" });
    try {
      await card.land();
      expect(card.read().task.status).toBe("review");
      expect(card.read().comments.some((c) => c.content.startsWith("Niente da atterrare") && c.content.includes("annullato"))).toBe(true);
    } finally { card.done(); }
  }, 30_000);

  test("«rimandare» written while the CI phase measures → the automatic land does not close", async () => {
    const card = await judgedCard({ history: "squashed", ciPhase: true });
    try {
      const landing = card.land();
      for (let i = 0; i < 60 && card.landIntent() !== "auto"; i++) await Bun.sleep(20);
      expect(card.landIntent()).toBe("auto");
      card.say("rimandare");
      card.release();
      await landing;
      expect(card.read().task.status).toBe("review");
      expect(card.read().comments.map((c) => c.content).join("\n")).not.toContain("approvata da una persona");
    } finally { card.done(); }
  }, 30_000);

  test("a new commit in the same round inherits neither the verdict nor the empty land", async () => {
    const card = await judgedCard({ history: "rewritten" });
    try {
      await card.land();
      card.deliverAgain();
      await card.sweepWithReview();
      expect(card.reviews()).toBe(1);
    } finally { card.done(); }
  }, 30_000);
});

describe("the proof «already on main» does not outlive a revert", () => {
  const held: [string, History][] = [
    ["a real merge, reverted", "reverted"],
    ["a squash with its merged pull request, reverted", "squash-reverted"],
    ["a branch of two commits on one file, reverted", "two-commits-reverted"],
    ["one part of the work taken back", "partly-reverted"],
  ];
  for (const [name, history] of held) {
    test(`${name} → the card stays in review`, async () => {
      const card = await judgedCard({ history, proofs: true });
      try {
        await card.land();
        const after = card.read();
        expect(after.task.status).toBe("review");
        expect(after.comments.some((c) => c.content.startsWith("Niente da atterrare") && c.content.includes("annullato"))).toBe(true);
        await card.sweepWithReview();
        expect(card.reviews()).toBe(0);
      } finally { card.done(); }
    }, 30_000);
  }

  for (const history of ["merged", "squashed"] as const) {
    test(`work really on main (${history}) → done`, async () => {
      const card = await judgedCard({ history, proofs: true });
      try {
        await card.land();
        expect(card.read().task.status).toBe("done");
      } finally { card.done(); }
    }, 30_000);
  }
});

describe("the hourly pass does not close work main took back", () => {
  test("a real merge, reverted, with the server's own question of main → no green row, no close", async () => {
    const card = await judgedCard({ history: "reverted", origin: true, realOnMain: true, unjudged: true });
    try {
      await card.sweepWithReview();
      const after = card.read();
      expect(after.task.status).toBe("review");
      expect(after.task.checks?.filter((r) => r.cmd.includes("scheduled")) ?? []).toEqual([]);
      expect(after.comments.map((c) => c.content).join("\n")).not.toContain("niente da fondere");
      // The thread says why the card stays, not only the table of outcomes.
      expect(after.comments.some((c) => c.content.includes("annullato"))).toBe(true);
      expect(card.reviews()).toBe(0);
    } finally { card.done(); }
  }, 30_000);

  test("work really on main → the pass closes it", async () => {
    const card = await judgedCard({ history: "merged", origin: true, realOnMain: true, unjudged: true });
    try {
      await card.sweepWithReview();
      expect(card.read().task.status).toBe("done");
    } finally { card.done(); }
  }, 30_000);
});

describe("an origin that does not answer closes nothing and drops no decision", () => {
  test("the automatic land waits, says so, and closes once main can be read", async () => {
    const card = await judgedCard({ history: "merged", origin: true, proofs: true });
    try {
      card.originDown();
      await card.land();
      expect(card.read().task.status).toBe("review");
      const said = card.read().comments.map((c) => c.content).join("\n");
      expect(said).toContain("Land in attesa");
      expect(said).not.toContain("annullato");
      card.originBack();
      await card.sweep();
      expect(card.read().task.status).toBe("done");
    } finally { card.done(); }
  }, 30_000);

  test("a person's land keeps the decision on a board with no CI phase, and the sweep asks it again", async () => {
    const card = await judgedCard({ history: "merged", origin: true, proofs: true, unjudged: true });
    try {
      card.originDown();
      await card.personLands();
      expect(card.read().task.status).toBe("review");
      expect(card.landIntent()).toBe("human");
      card.originBack();
      await card.sweep();
      expect(card.read().task.status).toBe("done");
    } finally { card.done(); }
  }, 30_000);

  test("a sweep that cannot queue the land keeps the reminder for the next one", async () => {
    const card = await judgedCard({ history: "merged", origin: true, proofs: true, unjudged: true });
    try {
      card.originDown();
      await card.personLands();
      card.originBack();
      // A question stops this sweep from asking the land.
      card.ask("which one?");
      await card.sweep();
      expect(card.read().task.status).toBe("review");
      card.ask(null);
      await card.sweep();
      expect(card.read().task.status).toBe("done");
    } finally { card.done(); }
  }, 30_000);
});
