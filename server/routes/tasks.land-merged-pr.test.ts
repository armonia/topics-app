/**
 * A card whose board pull request was squash-merged closes as landed.  @covers LAND-05
 *
 * 13/12, cards 9bffca9a (PR #3137), 2e686774 (PR #3474), bff04b52 (PR #3394):
 * the work was on main through a squash, but main holds none of the branch's
 * commits. With the branch level with main the land said there was nothing to
 * land and asked a person to approve, and the approval asked the same land again: a loop. With
 * the branch deleted the card could not be found at all. The merged pull
 * request is the proof: it closes the card done + landed, once, on a real git
 * repo. GitHub silent, an open PR or a foreign head keep the card in review.
 */
import { test, expect, describe } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createTasksRouter } from "./tasks";
import { createTaskService } from "../services/tasks";
import { createTaskAutoMerge } from "../services/task-automerge";
import { freshDb, makeCtx, call } from "./tasks-test-support";
import { gitEnv } from "../../tests/setup/bun-test-preload";

type Pr = Awaited<ReturnType<NonNullable<Parameters<typeof createTaskAutoMerge>[0]["pullRequestFor"]>>>;

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: gitEnv() });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

const BRANCH = "topics/timid-obsidian";

/** main + a card branch squash-merged onto it; `after` says what became of the branch. */
function squashed(after: "level" | "deleted") {
  const root = mkdtempSync(join(tmpdir(), "land-merged-pr-"));
  const repo = join(root, "repo");
  git(root, "init", "-q", "-b", "main", repo);
  git(repo, "config", "user.email", "t@t.t");
  git(repo, "config", "user.name", "t");
  writeFileSync(join(repo, "base.txt"), "base\n");
  git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", "base");
  git(repo, "switch", "-q", "-c", BRANCH);
  writeFileSync(join(repo, "card.txt"), "card work\n");
  git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", "the card's own work");
  const delivered = git(repo, "rev-parse", "HEAD");
  git(repo, "switch", "-q", "main");
  git(repo, "merge", "-q", "--squash", BRANCH);
  git(repo, "commit", "-q", "-m", `board: ${BRANCH} (#3394)`);
  // Main moves on and rewrites the same line: content no longer speaks for the delivery.
  writeFileSync(join(repo, "card.txt"), "rewritten by main\n");
  git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", "main rewrites the card's line");
  if (after === "level") git(repo, "branch", "-q", "-f", BRANCH, "main");
  else git(repo, "branch", "-q", "-D", BRANCH);
  return { root, repo, delivered };
}

type Prs = Awaited<ReturnType<NonNullable<Parameters<typeof createTaskAutoMerge>[0]["mergedPullRequestsFor"]>>>;

async function setup(after: "level" | "deleted", pr: () => Promise<Pr>, prs?: () => Promise<Prs>) {
  const { root, repo, delivered } = squashed(after);
  const db = freshDb(); const broadcasts: unknown[] = [];
  let asked = 0;
  const autoMerge = createTaskAutoMerge({
    resolveTaskMerge: () => (after === "level" ? { repoPath: repo, branch: BRANCH, defaultBranch: "main" } : null),
    declaredDelivery: () => ({ repoPath: repo, branch: after === "level" ? BRANCH : null, ownRefs: [BRANCH] }),
    pullRequestFor: async () => { asked++; return pr(); },
    ...(prs ? { mergedPullRequestsFor: async () => { asked++; return prs(); } } : {}),
  });
  const router = createTasksRouter(makeCtx(db, broadcasts), undefined, {
    autoMerge,
    alreadyLandedProof: async () => null,
    stampLanding: async (taskId, verdict) => {
      createTaskService(db).recordLandingState({ taskId, state: verdict as any, checkedAt: new Date().toISOString(), witnessed: true });
    },
  });
  db.run("INSERT INTO topics (id) VALUES ('top-pr')");
  const t = await (await call(router, "POST", "/api/boards/pX/tasks", { text: "card" }))!.json();
  db.prepare(
    "UPDATE tasks SET assigned_topic_id='top-pr', status='review', delivery_branch=?, delivery_commit=?, checks_state='pass', checks_commit=? WHERE id = ?",
  ).run(BRANCH, delivered, delivered, t.id);
  const land = async () => {
    await call(router, "POST", `/api/boards/pX/tasks/${t.id}/land`, {});
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const cur = createTaskService(db).get(t.id)!;
      if (cur.task.status === "done" || cur.comments.some((c) => /Niente da|non è su main|Land rifiutato|non si trova/.test(c.content))) break;
    }
    const got = createTaskService(db).get(t.id)!;
    return { task: got.task, said: got.comments.map((c) => c.content).join("\n") };
  };
  return { land, delivered, asked: () => asked, done: () => rmSync(root, { recursive: true, force: true }) };
}

const merged = (head: string) => async (): Promise<Pr> =>
  ({ ok: true, value: { number: 3394, state: "MERGED", mergeCommit: "e3e4056", headRefOid: head, armed: false, dequeued: false, intoDefault: true } });

describe("PR della board unita con squash: il land chiude la card come atterrata", () => {
  test("squash e poi ramo uguale a main → done e landed, niente «Niente da atterrare»", async () => {
    let head = "";
    const s = await setup("level", async () => merged(head)());
    head = s.delivered;
    try {
      const { task, said } = await s.land();
      expect(task.status).toBe("done");
      expect(task.landingState).toBe("landed");
      expect(said).not.toContain("Niente da atterrare");
    } finally { s.done(); }
  }, 30_000);

  test("squash e poi ramo cancellato → done e landed", async () => {
    let head = "";
    const s = await setup("deleted", async () => merged(head)());
    head = s.delivered;
    try {
      const { task } = await s.land();
      expect(task.status).toBe("done");
      expect(task.landingState).toBe("landed");
    } finally { s.done(); }
  }, 30_000);

  test("approvazione ripetuta: la seconda non rilancia il land né scrive un altro rifiuto", async () => {
    let head = "";
    const s = await setup("level", async () => merged(head)());
    head = s.delivered;
    try {
      await s.land();
      const asked = s.asked();
      const { task, said } = await s.land();
      expect(task.status).toBe("done");
      expect(said).not.toContain("Niente da atterrare");
      expect(s.asked()).toBe(asked);
    } finally { s.done(); }
  }, 30_000);

  test("GitHub muto, PR aperta o testa estranea → resta in review, mai landed", async () => {
    for (const after of ["level", "deleted"] as const) {
      for (const pr of [
        async (): Promise<Pr> => ({ ok: false, error: "gh: network down" }),
        async (): Promise<Pr> => ({ ok: true, value: null }),
        async (): Promise<Pr> => ({ ok: true, value: { number: 3394, state: "OPEN", mergeCommit: null, headRefOid: "x", armed: true, dequeued: false } }),
        merged("0000000000000000000000000000000000000000"),
      ]) {
        const s = await setup(after, pr);
        try {
          const { task } = await s.land();
          expect(task.status).toBe("review");
          expect(task.landingState).not.toBe("landed");
        } finally { s.done(); }
      }
    }
  }, 120_000);

  /**
   * Card f7778c9f (13/12): PR #3395 merged at 13:41, then a land opened and closed #3508 on the same
   * branch with nothing to bring, and the worktree was reaped. The newest PR of the branch is CLOSED:
   * asking only that one, the proof said "not merged" and the card sat in the CI phase, "repository
   * not found", until a person was asked. Every merged PR of the branch must count.
   */
  test("PR unita più vecchia dietro una PR chiusa più recente, ramo cancellato → done e landed", async () => {
    let head = "";
    const closed: Pr = { ok: true, value: { number: 3508, state: "CLOSED", mergeCommit: null, headRefOid: "c319ce58e959edfb774cf8e541a6ce8230de4aa4", armed: false, dequeued: false, intoDefault: true } };
    const s = await setup("deleted", async () => closed, async () => {
      const older = (await merged(head)()) as Extract<Pr, { ok: true }>;
      return { ok: true, value: [closed.ok ? closed.value! : older.value!, older.value!] };
    });
    head = s.delivered;
    try {
      const { task, said } = await s.land();
      expect(task.status).toBe("done");
      expect(task.landingState).toBe("landed");
      expect(said).not.toContain("non si trova");
    } finally { s.done(); }
  }, 30_000);
});
