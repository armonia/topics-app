/**
 * @covers KANBAN-RECON-07
 *
 * The conflict step on real git: the second card of two on one file goes back to
 * its author and reaches main with no person; the cap; a person's conflict; the
 * mechanical cure of the migrations list; the pull request of a redone base.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { createTasksRouter } from "./tasks";
import { freshDb, makeCtx } from "./tasks-test-support";
import { createTaskService } from "../services/tasks";
import { createTaskAutoMerge } from "../services/task-automerge";
import { deliveryPointer } from "../services/own-commits";
import { createConflictStep, MAX_CONFLICT_ROUNDS } from "../services/conflict-step";
import { setCardChoice } from "../services/step-owners";
import { turnOf } from "../../shared/step-owners";
import type { GithubPort } from "../services/ci-evidence";
import { decide } from "../services/reconciler/decide";
import { known, type CardFacts } from "../services/reconciler/types";
import { scheduledReviewCmd } from "../services/auto-land";

const root = mkdtempSync(join(tmpdir(), "conflict-step-"));
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe", env: gitEnv() });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}
function commit(dir: string, file: string, text: string, message = file): string {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text);
  git(dir, "add", file);
  git(dir, "commit", "-q", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}
let serial = 0;
function repo(files: Record<string, string>): string {
  const remote = join(root, `o${++serial}.git`);
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  const dir = join(root, `w${serial}`);
  git(root, "clone", "-q", remote, dir);
  git(dir, "config", "user.name", "t");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "checkout", "-q", "-B", "main");
  for (const [f, text] of Object.entries(files)) commit(dir, f, text);
  git(dir, "push", "-q", "origin", "main");
  return dir;
}
/** A branch off main with one change, published; main stays checked out. */
function branch(dir: string, name: string, file: string, text: string, from = "main"): string {
  git(dir, "checkout", "-q", "-b", name, from);
  const sha = commit(dir, file, text);
  git(dir, "push", "-q", "origin", name);
  git(dir, "checkout", "-q", "main");
  return sha;
}
function moveMain(dir: string, file: string, text: string, message = file): string {
  const sha = commit(dir, file, text, message);
  git(dir, "push", "-q", "origin", "main");
  return sha;
}

/** A card in review carrying `branchName` at `sha`. */
function card(db: ReturnType<typeof freshDb>, text: string, branchName: string, sha: string) {
  const svc = createTaskService(db);
  const t = svc.create({ projectId: "pX", text });
  db.prepare("UPDATE tasks SET status='review', delivery_branch=?, delivery_commit=? WHERE id = ?").run(branchName, sha, t.id);
  return t.id;
}

function step(db: ReturnType<typeof freshDb>, dir: string, extra: Partial<Parameters<typeof createConflictStep>[0]> = {}) {
  const svc = createTaskService(db);
  return createConflictStep({
    db, svc,
    repoOf: async () => dir,
    capture: async (taskId) => {
      const t = svc.get(taskId)!.task;
      // The real question the delivery capture asks: the merge commit has to be the card's own.
      const pointer = await deliveryPointer(dir, t.deliveryBranch!, { mainRef: "origin/main" });
      svc.recordDelivery({ taskId, branch: t.deliveryBranch!, commit: pointer!.commit, stat: null });
      return true;
    },
    regenerate: async (cwd) => {
      const names = readdirSync(join(cwd, "server/db/migrations")).sort();
      writeFileSync(join(cwd, "server/db/migrations-embedded.ts"), names.map((n) => `${n}\n`).join(""));
      return { code: 0 };
    },
    changed: () => {},
    ...extra,
  });
}

const thread = (db: ReturnType<typeof freshDb>, id: string) => createTaskService(db).get(id)!.comments.map((c) => c.content);

describe("two cards on the same file", () => {
  test("the second goes back to its author with the files and the card, and reaches main with no person", async () => {
    const dir = repo({ "server/lib/x.ts": "base\n" });
    const a = branch(dir, "topics/a", "server/lib/x.ts", "base\nfrom A\n");
    const b = branch(dir, "topics/b", "server/lib/x.ts", "base\nfrom B\n");
    const db = freshDb();
    const svc = createTaskService(db);
    const idA = card(db, "card A", "topics/a", a);
    const idB = card(db, "card B", "topics/b", b);
    const resumed: Array<[string, string]> = [];
    const dispatcher = { onEnterTodo() {}, onLeaveTodo() {}, onBlockerDone() {}, resume: async (id: string, msg: string) => { resumed.push([id, msg]); } };
    let sweep!: () => Promise<number>;
    let settled!: (projectId: string, taskId: string) => Promise<boolean>;
    const autoMerge = createTaskAutoMerge({
      resolveTaskMerge: () => null,
      declaredDelivery: (taskId) => ({ repoPath: dir, branch: svc.get(taskId)?.task.deliveryBranch ?? null }),
    });
    createTasksRouter(makeCtx(db, []), dispatcher as never, {
      autoMerge,
      integrationRepo: async () => dir,
      mergeQueueMode: async () => "off",
      deliveryFiles: async () => ["server/lib/x.ts"],
      deliveryReferenced: async () => [],
      onAutoLand: (api) => { sweep = api.sweepAutoLand; settled = api.returnConflict; },
    });
    svc.updateBoardSettings("pX", { dispatchAutoMerge: true, reviewChecks: [{ name: "ok", cmd: "true" }] });
    db.run("INSERT INTO topics (id) VALUES ('tb')");
    db.prepare("UPDATE tasks SET assigned_topic_id='tb' WHERE id = ?").run(idB);
    expect(settled).toBeDefined();

    // A lands first: B no longer merges.
    git(dir, "merge", "-q", "--no-ff", "-m", `Merge (card ${idA.slice(0, 8)})`, "topics/a");
    git(dir, "push", "-q", "origin", "main");
    svc.setLandIntent({ taskId: idB, who: "auto" });
    expect(await settled("pX", idB)).toBe(true);

    expect(svc.get(idB)!.task.status).toBe("in_progress");
    const [, message] = resumed[0]!;
    expect(message).toContain("- server/lib/x.ts");
    expect(message).toContain(`card ${idA.slice(0, 8)}: card A`);
    expect(message).toContain("git switch -c topics/b-r2");
    expect(message).toContain("git rebase origin/main");
    expect(message).not.toContain("force");

    // The author does what the message says.
    git(dir, "switch", "-q", "-c", "topics/b-r2", "topics/b");
    const rebase = Bun.spawnSync(["git", "-C", dir, "rebase", "origin/main"], { env: gitEnv(), stdout: "pipe", stderr: "pipe" });
    expect(rebase.exitCode).not.toBe(0);
    writeFileSync(join(dir, "server/lib/x.ts"), "base\nfrom A\nfrom B\n");
    git(dir, "add", "server/lib/x.ts");
    git(dir, "-c", "core.editor=true", "rebase", "--continue");
    git(dir, "push", "-q", "-u", "origin", "topics/b-r2");
    const redone = git(dir, "rev-parse", "HEAD");
    git(dir, "switch", "-q", "main");
    svc.recordDelivery({ taskId: idB, branch: "topics/b-r2", commit: redone, stat: null });
    db.prepare("UPDATE tasks SET status='review' WHERE id = ?").run(idB);
    const row = (name: string, cmd: string) => ({ name, cmd, ok: true, code: 0, ms: 1, timedOut: false, tail: "" });
    svc.recordChecks({ taskId: idB, state: "pass", commit: redone, runs: [row("ok", "true")] });
    // The content changed: the bar alone is not enough, a review of THIS commit is needed.
    await sweep();
    await Bun.sleep(300);
    expect(svc.get(idB)!.task.status).toBe("review");
    svc.recordChecks({ taskId: idB, state: "pass", commit: redone, runs: [row("ok", "true"), row("review", scheduledReviewCmd(redone))] });
    db.prepare("INSERT OR IGNORE INTO task_labels (task_id, label, created_at) VALUES (?, 'invisibile', ?)").run(idB, new Date().toISOString());

    for (let i = 0; i < 200 && svc.get(idB)!.task.status !== "done"; i++) { await sweep(); await Bun.sleep(50); }
    expect(svc.get(idB)!.task.status).toBe("done");
    expect(git(dir, "show", "main:server/lib/x.ts")).toBe("base\nfrom A\nfrom B");
  }, 60_000);
});

describe("the cap and the owner", () => {
  const conflicting = () => {
    const dir = repo({ "shared.txt": "base\n" });
    const sha = branch(dir, "topics/x", "shared.txt", "mine\n");
    moveMain(dir, "shared.txt", "theirs\n");
    const db = freshDb();
    return { dir, db, sha, id: card(db, "x", "topics/x", sha) };
  };

  test("after the capped rounds the card stops with the reason and is a person's", async () => {
    const { dir, db, id } = conflicting();
    const s = step(db, dir);
    for (let round = 0; round < MAX_CONFLICT_ROUNDS; round++) {
      const sha = branch(dir, `topics/x${round}`, "shared.txt", `mine ${round}\n`, "topics/x~1");
      db.prepare("UPDATE tasks SET delivery_branch=?, delivery_commit=? WHERE id = ?").run(`topics/x${round}`, sha, id);
      const plan = await s.plan(id);
      expect(plan.kind).toBe("send");
      if (plan.kind === "send") plan.sent();
    }
    expect((await s.plan(id)).kind).toBe("exhausted");
    expect((await s.plan(id)).kind).toBe("exhausted");
    const said = thread(db, id).filter((c) => c.startsWith("Card ferma: il conflitto"));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("shared.txt");
    expect(said[0]).toContain("Tocca a: una persona");
    const t = createTaskService(db).get(id)!.task;
    expect(turnOf({ status: t.status, autoMergeIntent: "board", deliveryCommit: t.deliveryCommit, reviewCleared: false, ownership: t.ownership })?.who).toBe("person");
  }, 60_000);

  test("a conflict that is a person's: nothing automatic", async () => {
    const { dir, db, id } = conflicting();
    setCardChoice(db, id, "conflict", "person", { actor: "u" });
    const bounced: string[] = [];
    let door!: (projectId: string, taskId: string) => Promise<boolean>;
    createTasksRouter(makeCtx(db, []), undefined, { integrationRepo: async () => dir, onAutoLand: (api) => { door = api.returnConflict; } });
    const before = git(dir, "for-each-ref", "--format=%(refname) %(objectname)");
    expect(await door("pX", id)).toBe(false);
    expect(createTaskService(db).get(id)!.task.status).toBe("review");
    expect(bounced).toHaveLength(0);
    expect(thread(db, id)).toHaveLength(0);
    expect(git(dir, "for-each-ref", "--format=%(refname) %(objectname)")).toBe(before);
  }, 30_000);

  test("a person's land does not cover content that changed with the new base", async () => {
    for (const [redone, kept] of [["mine\n", "human"], ["something else\n", null]] as const) {
      const dir = repo({ "shared.txt": "base\n", "other.txt": "o\n" });
      const sha = branch(dir, "topics/x", "shared.txt", "mine\n");
      const db = freshDb();
      const id = card(db, "x", "topics/x", sha);
      const svc = createTaskService(db);
      svc.setLandIntent({ taskId: id, who: "human" });
      moveMain(dir, "other.txt", "moved\n");
      const s = step(db, dir);
      const plan = await s.plan(id, { files: ["shared.txt"] });
      expect(plan.kind).toBe("send");
      if (plan.kind === "send") plan.sent();
      expect(svc.get(id)!.task.landIntent ?? null).toBeNull();
      const again = branch(dir, "topics/x-r2", "shared.txt", redone);
      db.prepare("UPDATE tasks SET delivery_branch='topics/x-r2', delivery_commit=? WHERE id = ?").run(again, id);
      expect(await s.settle(id)).toBe(true);
      expect(svc.get(id)!.task.landIntent ?? null).toBe(kept);
    }
  }, 30_000);
});

describe("the generated migrations list", () => {
  test("is cured by merging main, regenerating and publishing with no agent turn", async () => {
    const dir = repo({ "scripts/gen-migrations-manifest.ts": "// generator\n", "server/db/migrations/1-base.sql": "a", "server/db/migrations-embedded.ts": "1-base.sql\n" });
    git(dir, "checkout", "-q", "-b", "topics/m", "main");
    commit(dir, "server/db/migrations/3-mine.sql", "c");
    const sha = commit(dir, "server/db/migrations-embedded.ts", "1-base.sql\n3-mine.sql\n");
    git(dir, "push", "-q", "origin", "topics/m");
    git(dir, "checkout", "-q", "main");
    commit(dir, "server/db/migrations/2-theirs.sql", "b");
    moveMain(dir, "server/db/migrations-embedded.ts", "1-base.sql\n2-theirs.sql\n");
    const db = freshDb();
    const id = card(db, "m", "topics/m", sha);
    expect((await step(db, dir).plan(id)).kind).toBe("refreshed");
    const head = createTaskService(db).get(id)!.task.deliveryCommit!;
    expect(head).not.toBe(sha);
    expect(git(dir, "rev-parse", "origin/topics/m")).toBe(head);
    git(dir, "merge-base", "--is-ancestor", sha, head);
    git(dir, "merge-base", "--is-ancestor", "origin/main", head);
    expect(git(dir, "show", `${head}:server/db/migrations-embedded.ts`)).toBe("1-base.sql\n2-theirs.sql\n3-mine.sql");
  }, 30_000);
});

describe("the pull request of a redone base", () => {
  test("a new pull request on the delivered commit replaces the old one, once", async () => {
    const dir = repo({ "shared.txt": "base\n" });
    const sha = branch(dir, "topics/x-r2", "shared.txt", "mine\n");
    // Only the URL is read to tell a GitHub repository: the doors to it are faked.
    git(dir, "remote", "set-url", "origin", "https://github.com/acme/app.git");
    const db = freshDb();
    const id = card(db, "x", "topics/x-r2", sha);
    db.prepare("UPDATE tasks SET past_delivery_branches='topics/x' WHERE id = ?").run(id);
    const calls: string[] = [];
    const port: Partial<GithubPort> = {
      repo: async () => ({ ok: true, value: "acme/app" }),
      openPullRequest: async (_c, _r, b) => ({ ok: true, value: b === "topics/x" ? { number: 7, url: "u", headRefOid: "0".repeat(40) } : null }),
      push: async (_c, pushed, b, lease) => { calls.push(`push ${b} ${pushed === sha} ${lease ?? "plain"}`); return { ok: true, value: "pushed" }; },
      draftPullRequest: async (_c, _r, b) => { calls.push(`open ${b}`); return { ok: true, value: { number: 9, url: "u9" } }; },
      closePullRequest: async (_c, _r, pr, comment) => { calls.push(`close ${pr} ${comment}`); return { ok: true, value: "closed" }; },
    };
    const s = step(db, dir, { github: () => port as GithubPort });
    expect(await s.settle(id)).toBe(true);
    expect(await s.settle(id)).toBe(false);
    expect(calls).toEqual(["push topics/x-r2 true plain", "open topics/x-r2", "close 7 Superseded by #9."]);
    expect(readFileSync(join(dir, "shared.txt"), "utf8")).toBe("base\n");
  }, 30_000);
});

describe("the reconciler on a conflicting pull request", () => {
  const facts = (conflict: "ai" | "person", stuck: boolean): CardFacts => ({
    cardId: "c", projectId: "p", status: "review", archived: false, round: 1, commit: "abc1234",
    holds: { taken: false, question: null, bounceCap: false, deferredUntil: null, blocked: false, openSteps: false },
    policy: { owners: { work: "ai", review: "ai", approval: "ai", conflict }, dispatchOn: true, checksDeclared: false, reviewRequired: false, mergeApproved: true },
    turn: known("none"), machine: known({ block: null }), quota: known({ spentUntil: null }),
    branch: known({ exists: true, onMain: false }), pr: known({ state: "open", conflicting: true, behind: false }),
    checks: known({ state: "pass", commit: "abc1234", attempt: 0 }), review: known({ state: "none", commit: null }), land: known("idle"),
    conflictStuck: stuck,
  });

  test("goes to the conflict step, stops at the cap, and never acts on a person's conflict", () => {
    expect(decide(facts("ai", false), 0)).toMatchObject({ kind: "act", step: "bounce" });
    expect(decide(facts("ai", true), 0).kind).toBe("person");
    expect(decide(facts("person", false), 0).kind).toBe("person");
  });
});
