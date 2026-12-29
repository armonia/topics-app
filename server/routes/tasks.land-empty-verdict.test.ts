/**
 * A delivery made by a node, already on main, that an independent reviewer said «unire» about.  @covers LAND-35
 *
 * 29/12, card 21d51c9f: the node's branch had no file differing from main (the work was merged by another pull
 * request). Each «unire» was followed by «Niente da atterrare» and then by another review of the same commit, for
 * ever: with no checkout on this machine the emptiness read as unknown, and the automatic land never closes.
 */
import { test, expect, describe } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createTasksRouter } from "./tasks";
import { createTaskService } from "../services/tasks";
import { writeWorkflowRules } from "../services/board-workflow";
import { createTaskAutoMerge } from "../services/task-automerge";
import { freshDb, makeCtx, call } from "./tasks-test-support";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const BRANCH = "topics/node-work";

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: gitEnv() });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

/** A node's branch squash-merged onto main; `rewritten` = main edited the same file afterwards. */
function nodeBranchOnMain(rewritten: boolean) {
  const root = mkdtempSync(join(tmpdir(), "land-empty-verdict-"));
  const repo = join(root, "repo");
  git(root, "init", "-q", "-b", "main", repo);
  git(repo, "config", "user.email", "t@t.t");
  git(repo, "config", "user.name", "t");
  writeFileSync(join(repo, "base.txt"), "base\n");
  git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", "base");
  git(repo, "switch", "-q", "-c", BRANCH);
  writeFileSync(join(repo, "work.txt"), "node work\n");
  git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", "the node's work");
  const delivered = git(repo, "rev-parse", "HEAD");
  git(repo, "switch", "-q", "main");
  git(repo, "merge", "-q", "--squash", BRANCH);
  git(repo, "commit", "-q", "-m", "another pull request (#6262)");
  if (rewritten) {
    writeFileSync(join(repo, "work.txt"), "node work\nmain added a line\n");
    git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", "main edits the same file");
  }
  return { root, repo, delivered };
}

async function judgedCard(o: { rewritten: boolean; verdict: string }) {
  const { root, repo, delivered } = nodeBranchOnMain(o.rewritten);
  const db = freshDb();
  const svc = createTaskService(db);
  let reviews = 0;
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
    alreadyLandedProof: async () => null,
    stampLanding: async () => undefined,
    scheduledReviewDoors: {
      inspect: async () => ({ kind: "green", tested: [] }),
      sense: async () => { reviews++; return { kind: "person", why: "asked again" }; },
      falseMainClaims: async () => [],
      onMain: async () => false,
    },
    onAutoLand: (api: NonNullable<typeof auto>) => { auto = api; },
    autoMerge: createTaskAutoMerge({
      resolveTaskMerge: () => null,
      declaredDelivery: () => ({ repoPath: repo, branch: BRANCH, ownRefs: [BRANCH] }),
      pullRequestFor: async () => ({ ok: true, value: null }),
    }),
  } as Parameters<typeof createTasksRouter>[2]);
  db.run("INSERT INTO topics (id) VALUES ('top-author')");
  const t = await (await call(router, "POST", "/api/boards/pX/tasks", { text: "card" }))!.json();
  svc.updateBoardSettings(t.projectId, { dispatchAutoMerge: true, delegateSightOk: true, reviewChecks: [{ name: "ok", cmd: "true" }] });
  const bar = JSON.stringify([{ name: "ok", cmd: "true", ok: true, code: 0, ms: 1, timedOut: false }]);
  const reviewAt = new Date(Date.now() - 3_600_000).toISOString();
  db.prepare(
    "UPDATE tasks SET assigned_topic_id='top-author', status='review', delivery_branch=?, delivery_commit=?, checks_state='pass', checks_commit=?, checks_json=?, review_at=? WHERE id = ?",
  ).run(BRANCH, delivered, delivered, bar, reviewAt, t.id);
  svc.addComment({ taskId: t.id, author: "agent:reviewer-session", content: `Verdetto: ${o.verdict}. Prove: bun test work.test.ts` });
  const read = () => svc.get(t.id)!;
  const land = async () => {
    await auto!.tryAutoLand(t.projectId, t.id);
    for (let i = 0; i < 60; i++) {
      await Bun.sleep(50);
      if (read().task.status === "done" || read().comments.some((c) => c.content.startsWith("Niente da atterrare"))) break;
    }
  };
  // The hourly review turned on after the verdict, and the card long enough in review to be due.
  const sweepWithReview = async () => {
    db.run("CREATE TABLE IF NOT EXISTS board_workflow_rules (scope TEXT PRIMARY KEY, ci_phase INTEGER, person_paths TEXT, scheduled_review_minutes INTEGER, reviewer_models TEXT, updated_at TEXT NOT NULL)");
    writeWorkflowRules(db, "*", { scheduledReviewMinutes: 10 }, new Date().toISOString());
    await auto!.sweepAutoLand();
    await Bun.sleep(300);
  };
  return { land, read, sweepWithReview, reviews: () => reviews, done: () => rmSync(root, { recursive: true, force: true }) };
}

describe("an empty node delivery with a reviewer's verdict", () => {
  test("verified empty against main and «unire» → done with the note, and no second review", async () => {
    const card = await judgedCard({ rewritten: false, verdict: "unire" });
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
    const card = await judgedCard({ rewritten: true, verdict: "unire" });
    try {
      await card.land();
      expect(card.read().task.status).toBe("review");
      expect(card.read().comments.some((c) => c.content.startsWith("Niente da atterrare"))).toBe(true);
      await card.sweepWithReview();
      expect(card.read().task.status).toBe("review");
      expect(card.reviews()).toBe(0);
    } finally { card.done(); }
  }, 30_000);
});
