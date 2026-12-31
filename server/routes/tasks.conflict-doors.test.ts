/**
 * @covers KANBAN-RECON-07
 *
 * The other doors of the conflict step, on real git: a run on another machine,
 * a registry that still names the old branch, branch names already taken, a
 * card already in `done`, a cure that cannot finish, the merge switch off.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { createTasksRouter } from "./tasks";
import { freshDb, makeCtx } from "./tasks-test-support";
import { branch, card, commit, dropRepos, git, moveMain, repo, root } from "./conflict-repo.fixture";
import { createLandConflicts } from "./tasks-land-conflict";
import { createTaskService } from "../services/tasks";
import { conflictRounds, createConflictStep, MAX_CONFLICT_ROUNDS, redoneBranch, stuckConflictCommit, withoutRedoneBranches } from "../services/conflict-step";
import { conflictRefusalForBranch } from "../services/delivery-conflict-gate";
import { resolveDeliveryBranch } from "../services/delivery-branch-ref";
import { nodeRunDelivery } from "../services/node-run-head";
import { MAX_AUTO_BOUNCES, RED_BOUNCE_NOTE } from "../services/red-bounce";
import { MAX_ROUNDS } from "../services/bounce-rounds";
import { deliveryPointer } from "../../scripts/lib/git/own-commits";
import { strayBranches } from "../services/stray-branches";
import { defaultRunGit as runGit } from "../../scripts/lib/git/own-commits";

afterAll(dropRepos);

/** A published branch and a main that changed the same line. */
function conflicting(name = "topics/x") {
  const dir = repo({ "shared.txt": "base\n" });
  const sha = branch(dir, name, "shared.txt", "mine\n");
  moveMain(dir, "shared.txt", "theirs\n");
  const db = freshDb();
  return { dir, db, sha, svc: createTaskService(db), id: card(db, "x", name, sha) };
}

const stepOn = (db: ReturnType<typeof freshDb>, dir: string, extra: Partial<Parameters<typeof createConflictStep>[0]> = {}) =>
  createConflictStep({
    db, svc: createTaskService(db), repoOf: async () => dir, capture: async () => true,
    regenerate: async () => ({ code: 0 }), changed: () => {}, ...extra,
  });

/** Rebases the current branch of `cwd` on main, resolving the one conflict. */
function redo(cwd: string): string {
  Bun.spawnSync(["git", "-C", cwd, "rebase", "origin/main"], { env: gitEnv(), stdout: "pipe", stderr: "pipe" });
  writeFileSync(join(cwd, "shared.txt"), "theirs\nmine\n");
  git(cwd, "add", "shared.txt");
  git(cwd, "-c", "core.editor=true", "rebase", "--continue");
  return git(cwd, "rev-parse", "HEAD");
}

const exists = async (path: string, name: string) => (await runGit(path, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`])).code === 0;

describe("a run on another machine", () => {
  test("is told to stay on its branch, and what it redoes there is delivered", async () => {
    const { dir, db, id, svc } = conflicting("topics/node-one");
    const atGate = await conflictRefusalForBranch(dir, "topics/node-one", { db, svc, taskId: id, askAfter: false });
    const fromStep = await stepOn(db, dir, { onNode: () => true }).plan(id);
    for (const message of [atGate!, fromStep.kind === "send" ? fromStep.message : ""]) {
      expect(message).toContain("git rebase origin/main");
      expect(message).not.toContain("git switch");
      expect(message).not.toContain("git push");
    }

    // The new run is born on a branch of its own, from the delivered one.
    const run = join(root, `${id}-run`);
    git(dir, "worktree", "add", "-q", "-b", "topics/node-two", run, "origin/topics/node-one");
    const redone = redo(run);
    const delivery = await nodeRunDelivery(
      runGit,
      () => ({ absPath: run, branchName: "topics/node-two", mode: "branch" }),
      { id, deliveryBranch: "topics/node-two", deliveryCommit: redone },
    );
    expect(delivery).toEqual({ branch: "topics/node-two", commit: redone, reason: null });
  }, 30_000);
});

describe("a registry that still names the old branch", () => {
  test("follows the ordered branch once it exists, and the old one is no stray work", async () => {
    const { dir, db, id, sha } = conflicting();
    const tree = join(root, `${id}-tree`);
    git(dir, "worktree", "add", "-q", tree, "topics/x");
    const plan = await stepOn(db, dir).plan(id);
    if (plan.kind !== "send") throw new Error("expected the author");
    await plan.sent();
    const adopted: string[] = [];
    const resolve = () => resolveDeliveryBranch({
      worktreeOfTask: () => ({ mode: "branch", branchName: "topics/x", projectId: "s", absPath: tree }),
      storeRepoPath: () => dir,
      recordedDelivery: () => null,
      boardRepoPath: () => null,
      branchExists: exists,
      redoneAs: (card, from) => redoneBranch(db, card, from),
      adoptBranch: (_card, name) => { adopted.push(name); },
    }, id);
    // Ordered and not made yet: the branch it has is the truth.
    expect((await resolve())?.branch).toBe("topics/x");

    git(tree, "switch", "-q", "-c", "topics/x-r2");
    const redone = redo(tree);
    const ref = await resolve();
    expect(ref?.branch).toBe("topics/x-r2");
    expect(adopted).toEqual(["topics/x-r2"]);
    expect((await deliveryPointer(ref!.repoPath, ref!.branch, { mainRef: "origin/main" }))?.commit).toBe(redone);

    const stray = (await strayBranches(tree, "topics/x-r2"))!;
    expect(stray.map((s) => s.branch)).toEqual(["topics/x"]);
    expect(await withoutRedoneBranches(db, id, tree, stray)).toEqual([]);
    // A commit added to the old branch after it was sent back is work again.
    git(tree, "switch", "-q", "topics/x");
    expect(git(tree, "rev-parse", "HEAD")).toBe(sha);
    commit(tree, "late.txt", "late\n");
    git(tree, "switch", "-q", "topics/x-r2");
    expect(await withoutRedoneBranches(db, id, tree, (await strayBranches(tree, "topics/x-r2"))!)).toHaveLength(1);
  }, 30_000);
});

describe("the name of the new branch", () => {
  test("goes past the ones already taken, also when a person's word restarts the rounds", async () => {
    const { dir, db, id, svc } = conflicting("topics/x-r2");
    branch(dir, "topics/x-r3", "other.txt", "o\n");
    git(dir, "branch", "-q", "-D", "topics/x-r3"); // taken on origin only
    git(dir, "update-ref", "-d", "refs/remotes/origin/topics/x-r3");
    svc.addComment({ taskId: id, author: "owner", content: "try again" });
    expect(conflictRounds(db, id, svc.get(id)!.comments)).toBe(0);
    const plan = await stepOn(db, dir).plan(id);
    expect(plan.kind === "send" ? plan.message : "").toContain("git switch -c topics/x-r4");
  }, 30_000);
});

describe("a merge that starts from done", () => {
  const land = async (doneActor: "system" | "human") => {
    const { dir, db, id, svc, sha } = conflicting();
    db.prepare("UPDATE tasks SET status = 'done', done_actor = ? WHERE id = ?").run(doneActor, id);
    const sent: string[] = [];
    const { landConflict } = createLandConflicts({
      db, svc, opts: { integrationRepo: async () => dir }, capture: async () => true,
      turnIsLive: () => false, onNode: () => false, broadcast: () => {}, bounce: () => true,
      sendBack: (_p, _t, message) => { sent.push(message); },
    });
    await landConflict({ projectId: "pX", taskId: id, res: { status: "conflict", conflictFiles: ["shared.txt"] } as never, toMerge: sha, closedByHuman: doneActor === "human" });
    return { status: svc.get(id)!.task.status, sent, rounds: conflictRounds(db, id, []) };
  };

  test("a card the machine closed gets the step: files, branch and a counted round", async () => {
    const out = await land("system");
    expect(out).toMatchObject({ status: "in_progress", rounds: 1 });
    expect(out.sent[0]).toContain("- shared.txt");
    expect(out.sent[0]).toContain("git switch -c topics/x-r2");
  }, 30_000);

  test("a card a person closed stays closed", async () => {
    expect(await land("human")).toEqual({ status: "done", sent: [], rounds: 0 });
  }, 30_000);
});

describe("a mechanical cure that cannot finish", () => {
  test("publishes nothing when the local branch cannot follow, and the round is the author's", async () => {
    const dir = repo({ "a.txt": "a\n" });
    const sha = branch(dir, "topics/m", "mine.txt", "mine\n");
    moveMain(dir, "a.txt", "moved\n");
    // Its checkout holds an unsaved edit of a file main changed.
    const tree = join(root, "dirty-tree");
    git(dir, "worktree", "add", "-q", tree, "topics/m");
    writeFileSync(join(tree, "a.txt"), "unsaved\n");
    const db = freshDb();
    const id = card(db, "m", "topics/m", sha);
    const plan = await stepOn(db, dir).plan(id);
    expect(plan.kind).toBe("send");
    expect(git(dir, "ls-remote", "origin", "refs/heads/topics/m").split("\t")[0]).toBe(sha);
    if (plan.kind === "send") await plan.sent();
    expect(conflictRounds(db, id, [])).toBe(1);
  }, 30_000);

  test("counts the round when it fails during a merge, and waits outside one", async () => {
    const dir = repo({ "scripts/gen-migrations-manifest.ts": "// generator\n", "a.txt": "a\n" });
    const sha = branch(dir, "topics/m", "mine.txt", "mine\n");
    moveMain(dir, "a.txt", "moved\n");
    const db = freshDb();
    const id = card(db, "m", "topics/m", sha);
    const s = stepOn(db, dir, { regenerate: async () => ({ code: 1 }) });
    expect((await s.plan(id)).kind).toBe("wait");
    expect((await s.plan(id, { force: true })).kind).toBe("send");
  }, 30_000);
});

describe("the merge switch off", () => {
  test("the conflict stays the AI's: sent back, and on redelivery settled without landing", async () => {
    const { dir, db, id, svc } = conflicting();
    db.prepare("UPDATE tasks SET auto_merge_intent = 'no' WHERE id = ?").run(id);
    db.run("INSERT INTO topics (id) VALUES ('t')");
    db.prepare("UPDATE tasks SET assigned_topic_id = 't' WHERE id = ?").run(id);
    let sweep!: () => Promise<number>;
    let door!: (projectId: string, taskId: string) => Promise<boolean>;
    const dispatcher = { onEnterTodo() {}, onLeaveTodo() {}, onBlockerDone() {}, resume: async () => {} };
    createTasksRouter(makeCtx(db, []), dispatcher as never, {
      integrationRepo: async () => dir, onAutoLand: (api) => { sweep = api.sweepAutoLand; door = api.returnConflict; },
    });
    const main = git(dir, "rev-parse", "origin/main");
    expect(await door("pX", id)).toBe(true);
    expect(svc.get(id)!.task.status).toBe("in_progress");

    git(dir, "switch", "-q", "-c", "topics/x-r2", "topics/x");
    const redone = redo(dir);
    git(dir, "push", "-q", "-u", "origin", "topics/x-r2");
    git(dir, "switch", "-q", "main");
    db.prepare("UPDATE tasks SET status = 'review', delivery_branch = 'topics/x-r2', delivery_commit = ? WHERE id = ?").run(redone, id);
    await sweep();
    const settled = db.query("SELECT quote FROM card_step_log WHERE card_id = ? AND step = 'delivery_settled'").all(id);
    expect(settled).toEqual([{ quote: redone }]);
    expect(svc.get(id)!.task.status).toBe("review");
    expect(git(dir, "rev-parse", "origin/main")).toBe(main);
  }, 30_000);
});

describe("the cap of send backs, met on a conflict", () => {
  /** A card in review with a live worktree, and the door the sweep and the reconciler knock on. */
  function atTheDoor() {
    const base = conflicting();
    const { db, dir, id } = base;
    db.run("INSERT INTO topics (id) VALUES ('t')");
    db.prepare("UPDATE tasks SET assigned_topic_id = 't' WHERE id = ?").run(id);
    const tree = join(root, `${id}-tree`);
    git(dir, "worktree", "add", "-q", tree, "topics/x");
    let door!: (projectId: string, taskId: string) => Promise<boolean>;
    const dispatcher = { onEnterTodo() {}, onLeaveTodo() {}, onBlockerDone() {}, resume: async () => {} };
    createTasksRouter(makeCtx(db, []), dispatcher as never, {
      integrationRepo: async () => dir, onAutoLand: (api) => { door = api.returnConflict; },
      switchTaskBranch: async (_id, name) => (await runGit(tree, ["switch", "-C", name])).code === 0,
    });
    const knock = () => door("pX", id);
    // A send back clears the delivery snapshot: the author hands in the very same commit.
    const redeliver = () => db.prepare("UPDATE tasks SET status = 'review', delivery_branch = 'topics/x', delivery_commit = ? WHERE id = ?").run(base.sha, id);
    const redBounce = (round: number) => base.svc.addComment({ taskId: id, author: "system", content: `${RED_BOUNCE_NOTE} (giro ${round}).` });
    const branches = () => git(dir, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").sort();
    const stopped = () => base.svc.get(id)!.comments.map((c) => c.content).filter((c) => c.startsWith("Card ferma: il conflitto"));
    return { ...base, knock, redeliver, redBounce, branches, stopped };
  }

  test("no thread says a card was sent back when the cap kept it in review", async () => {
    const card = atTheDoor();
    for (let i = 0; i < 3; i++) {
      card.db.prepare("INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES (?, ?, 'dispatcher', 'review→in_progress', 'status', ?)")
        .run(`n${i}-${card.id}`, card.id, new Date().toISOString());
    }
    expect(await card.knock()).toBe(false);
    expectStopped(card);
    expect(card.svc.get(card.id)!.comments.filter((c) => c.content.startsWith(RED_BOUNCE_NOTE))).toEqual([]);
  }, 60_000);

  const expectStopped = (card: ReturnType<typeof atTheDoor>) => {
    const t = card.svc.get(card.id)!.task;
    expect(t.status).toBe("review");
    expect(card.stopped()).toHaveLength(1);
    expect(card.stopped()[0]).toContain("Tocca a: una persona");
    expect(stuckConflictCommit(card.db, card.id)).toBe(t.deliveryCommit!);
  };

  test("red rounds and one conflict fill it: the next conflict stops the card with the reason, and makes no branch", async () => {
    const card = atTheDoor();
    for (let i = 1; i < MAX_AUTO_BOUNCES; i++) card.redBounce(i);
    expect(await card.knock()).toBe(true);
    card.redeliver();
    const before = card.branches();
    expect(before).toContain("topics/x-r2");
    expect(await card.knock()).toBe(false);
    expect(await card.knock()).toBe(false);
    expectStopped(card);
    expect(card.branches()).toEqual(before);
  }, 60_000);

  test("the same commit delivered again counts a round each time it is sent back", async () => {
    const card = atTheDoor();
    for (let round = 1; round <= MAX_CONFLICT_ROUNDS; round++) {
      expect(await card.knock()).toBe(true);
      expect(conflictRounds(card.db, card.id, card.svc.get(card.id)!.comments)).toBe(round);
      card.redeliver();
    }
    expect(await card.knock()).toBe(false);
    expectStopped(card);
  }, 60_000);

  test("the cap on review → work refuses it: same reason, no branch", async () => {
    const card = atTheDoor();
    for (let i = 0; i < 3; i++) {
      card.db.prepare("INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES (?, ?, 'dispatcher', 'review→in_progress', 'status', ?)")
        .run(`s${i}-${card.id}`, card.id, new Date().toISOString());
    }
    const before = card.branches();
    expect(await card.knock()).toBe(false);
    expect(await card.knock()).toBe(false);
    expectStopped(card);
    expect(card.branches()).toEqual(before);
    expect(conflictRounds(card.db, card.id, [])).toBe(0);
  }, 60_000);

  test("a card asking a person something is left as it is: no stop, no branch", async () => {
    const card = atTheDoor();
    card.db.prepare("UPDATE tasks SET human_ask = 'which one?' WHERE id = ?").run(card.id);
    const before = card.branches();
    expect(await card.knock()).toBe(false);
    expect(card.stopped()).toHaveLength(0);
    expect(card.branches()).toEqual(before);
  }, 30_000);
  describe("on a board whose reconciler is on", () => {
    /** The route tests' schema is reduced: the reconciler's two tables come from their migrations. */
    const switchOn = (card: ReturnType<typeof atTheDoor>) => {
      for (const file of ["20261223100000-reconciler.sql", "20261224200000-reconciler-review.sql"]) {
        card.db.run(readFileSync(join(import.meta.dir, "../../runtime/db/migrations", file), "utf8"));
      }
      card.db.run("INSERT INTO reconciler_boards (project_id, mode, updated_at) VALUES ('pX', 'on', 0)");
    };

    test("the red rounds cap nothing: the conflict is sent back, up to its own three rounds", async () => {
      const card = atTheDoor();
      switchOn(card);
      for (let i = 1; i <= MAX_AUTO_BOUNCES; i++) card.redBounce(i);
      for (let round = 1; round <= MAX_CONFLICT_ROUNDS; round++) {
        expect(await card.knock()).toBe(true);
        card.redeliver();
      }
      expect(await card.knock()).toBe(false);
      expectStopped(card);
    }, 60_000);

    test("the single count of send backs refuses it: the card stops with the reason, and makes no branch", async () => {
      const card = atTheDoor();
      switchOn(card);
      for (let i = 0; i < MAX_ROUNDS; i++) {
        card.db.run("INSERT INTO card_bounce_log (card_id, cause, object, commit_sha, actor, at) VALUES (?, 'other', ?, NULL, 'system', ?)",
          [card.id, `o${i}`, new Date().toISOString()]);
      }
      const before = card.branches();
      expect(await card.knock()).toBe(false);
      expectStopped(card);
      expect(card.branches()).toEqual(before);
    }, 60_000);
  });
});

describe("every send back is a round", () => {
  test("also at the node door, for the same commit", async () => {
    const { dir, db, id, svc } = conflicting();
    for (let round = 1; round <= MAX_CONFLICT_ROUNDS; round++) {
      expect(await conflictRefusalForBranch(dir, "topics/x", { db, svc, taskId: id, askAfter: false })).not.toBeNull();
      expect(conflictRounds(db, id, [])).toBe(round);
    }
    expect(await conflictRefusalForBranch(dir, "topics/x", { db, svc, taskId: id, askAfter: false })).toBeNull();
  }, 30_000);

  test("a person's land given before the first one still holds after the second", async () => {
    const { dir, db, id, svc, sha } = conflicting();
    svc.setLandIntent({ taskId: id, who: "human" });
    const s = stepOn(db, dir);
    for (let round = 0; round < 2; round++) {
      const plan = await s.plan(id);
      if (plan.kind !== "send") throw new Error("expected the author");
      await plan.sent();
    }
    expect(svc.get(id)!.task.landIntent ?? null).toBeNull();
    git(dir, "switch", "-q", "-c", "topics/x-r2", sha);
    const redone = redo(dir);
    git(dir, "switch", "-q", "main");
    db.prepare("UPDATE tasks SET delivery_branch = 'topics/x-r2', delivery_commit = ? WHERE id = ?").run(redone, id);
    // Resolved by hand, so the content changed: the yes is dropped and the card says why.
    expect(await s.settle(id)).toBe(true);
    expect(svc.get(id)!.comments.some((c) => c.content.startsWith("Il contenuto è cambiato"))).toBe(true);
  }, 30_000);
});

describe("a land the cap on review → work keeps in review", () => {
  test("says why and who has it", async () => {
    const { dir, db, id, svc, sha } = conflicting();
    for (let i = 0; i < 3; i++) {
      db.prepare("INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES (?, ?, 'dispatcher', 'review→in_progress', 'status', ?)")
        .run(`l${i}-${id}`, id, new Date().toISOString());
    }
    const sent: string[] = [];
    const { landConflict } = createLandConflicts({
      db, svc, opts: { integrationRepo: async () => dir }, capture: async () => true,
      turnIsLive: () => false, onNode: () => false, broadcast: () => {}, bounce: () => true,
      sendBack: (_p, _t, message) => { sent.push(message); },
    });
    await landConflict({ projectId: "pX", taskId: id, res: { status: "conflict", conflictFiles: ["shared.txt"] } as never, toMerge: sha, closedByHuman: false });
    expect(svc.get(id)!.task.status).toBe("review");
    expect(sent).toEqual([]);
    expect(svc.get(id)!.comments.filter((c) => c.content.startsWith("Card ferma: il conflitto"))).toHaveLength(1);
  }, 30_000);
});

describe("a decided land whose pull request conflicts, met by the sweep", () => {
  /** A green card in review with a person's «land it», behind the real router. */
  function decided() {
    const base = conflicting();
    const { db, dir, id, svc } = base;
    db.run("INSERT INTO topics (id) VALUES ('t')");
    db.prepare("UPDATE tasks SET assigned_topic_id = 't', checks_state = 'pass', checks_commit = delivery_commit WHERE id = ?").run(id);
    svc.setLandIntent({ taskId: id, who: "human" });
    let sweep!: () => Promise<number>;
    const dispatcher = { onEnterTodo() {}, onLeaveTodo() {}, onBlockerDone() {}, resume: async () => {} };
    createTasksRouter(makeCtx(db, []), dispatcher as never, {
      integrationRepo: async () => dir, reviewPrMergeable: async () => "CONFLICTING",
      onAutoLand: (api) => { sweep = api.sweepAutoLand; },
    });
    const thread = () => svc.get(id)!.comments.map((c) => c.content);
    return { ...base, sweep: () => sweep(), thread };
  }

  test("is sent back within one sweep, and the yes waits for what comes back", async () => {
    const card = decided();
    await card.sweep();
    expect(card.svc.get(card.id)!.task.status).toBe("in_progress");
    expect(card.svc.get(card.id)!.task.landIntent ?? null).toBeNull();
    expect(conflictRounds(card.db, card.id, [])).toBe(1);
  }, 60_000);

  test("with no verdict on the commit (no CI runs on a conflicting pull request) it is sent back all the same", async () => {
    const card = decided();
    card.db.prepare("UPDATE tasks SET checks_state = 'unknown', checks_commit = NULL WHERE id = ?").run(card.id);
    await card.sweep();
    expect(card.svc.get(card.id)!.task.status).toBe("in_progress");
  }, 60_000);

  test("at the cap it stops with the reason, the land dropped, and no line says it was sent back", async () => {
    const card = decided();
    for (let i = 0; i < 3; i++) {
      card.db.prepare("INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES (?, ?, 'dispatcher', 'review→in_progress', 'status', ?)")
        .run(`w${i}-${card.id}`, card.id, new Date().toISOString());
    }
    await card.sweep();
    const t = card.svc.get(card.id)!.task;
    expect([t.status, t.landIntent ?? null]).toEqual(["review", null]);
    expect(card.thread().filter((c) => c.startsWith("Card ferma: il conflitto"))).toHaveLength(1);
    expect(card.thread().filter((c) => c.startsWith(RED_BOUNCE_NOTE))).toEqual([]);
  }, 60_000);

  test("when the conflict is a person's it stops and says so, once", async () => {
    const card = decided();
    card.db.run("INSERT INTO card_step_owners (card_id, step, owner) VALUES (?, 'conflict', 'person')", [card.id]);
    await card.sweep();
    await card.sweep();
    const t = card.svc.get(card.id)!.task;
    expect([t.status, t.landIntent ?? null]).toEqual(["review", null]);
    expect(card.thread().filter((c) => c.startsWith("Card ferma: il conflitto"))).toHaveLength(1);
  }, 60_000);
});
