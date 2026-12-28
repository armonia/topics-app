/**
 * @covers LAND-04
 *
 * The checkouts of this file live in `{worktree root}/_scratch/node-checks` (WORKTREE-STD-02), so the cut
 * release that must not block the land (LAND-19) and the boot sweep that must empty the folder (LAND-20)
 * are proved where the standard put them:
 *
 * @covers WORKTREE-STD-02+LAND-19
 * @covers WORKTREE-STD-02+LAND-20
 *
 * A node check checkout cut mid-release must not block the land (card 8e9c2873).
 *
 * @covers LAND-19
 *
 * The shutdown path: `stopReviewChecks` ends the round, the meter's `finally`
 * releases the checkout, and `process.exit` reaps the git it started. Here the
 * cut is simulated at every place it can land, on a real repository, and then
 * the same land a review approval runs is asked to merge the branch.
 *
 * @covers LAND-20
 *
 * What a process left when it died (whole checkouts, copies moved aside, folders
 * the macOS $TMPDIR cleaner emptied) is gone after the next boot sweep, from the
 * disk and from `git worktree list`; a checkout in use, or another server's, is not.
 */
import { describe, test, expect, afterEach } from "bun:test";
import { execFileSync } from "child_process";
import { existsSync, mkdirSync, readdirSync, mkdtempSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { basename, join } from "path";
import { createNodeCheckWorktrees, nodeCheckRoot, openNodeCheckWorktree, openNodeDeliveryCheckout, resolveNodeCheckoutTarget } from "./node-check-worktree";
import { createTaskAutoMerge } from "./task-automerge";
import { awaitCiEvidence, githubPort } from "./ci-evidence";
import { fakeClock, fakePort, run } from "./ci-evidence.testkit";
import { E2E_CI_CHECK } from "../../shared/board";
import type { DiscardGit } from "../lib/worktree-discard";
import { slackMs } from "../../tests/helpers/time-slack";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const BRANCH = "topics/node-delivery";
const WITH_REAL_GIT = slackMs(30_000);

const created: string[] = [];
afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { env: gitEnv(), cwd, stdio: ["ignore", "pipe", "pipe"] }).toString("utf8");
}

const realGit: DiscardGit = async (cwd, args) => {
  try {
    git(cwd, ...args);
    return { code: 0 };
  } catch {
    return { code: 1 };
  }
};

/** A repo whose card branch is behind main, so the land has to realign it first. */
function repoWithNodeBranch(): { repo: string; checks: string } {
  const dir = mkdtempSync(join(tmpdir(), "node-check-wt-"));
  created.push(dir);
  const repo = join(dir, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "commit.gpgsign", "false");
  for (const name of ["LICENSE", "CHANGELOG.md", "README.md"]) writeFileSync(join(repo, name), `${name}\n`);
  for (const sub of ["landing", "tools", "server"]) {
    mkdirSync(join(repo, sub));
    for (let i = 0; i < 20; i++) writeFileSync(join(repo, sub, `f${i}.txt`), `${sub} ${i}\n`);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "root");
  git(repo, "switch", "-q", "-c", BRANCH);
  writeFileSync(join(repo, "server", "delivered.txt"), "node work\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "node delivery");
  git(repo, "switch", "-q", "main");
  writeFileSync(join(repo, "main-moved.txt"), "main moved on\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "main moved");
  return { repo, checks: join(dir, "checks") };
}

/** Delete every other tracked file of `tree`: what a deletion killed half-way leaves. */
function deleteHalf(tree: string): void {
  const files = git(tree, "ls-files").split("\n").filter(Boolean);
  files.forEach((f, i) => { if (i % 2 === 0) unlinkSync(join(tree, f)); });
}

async function measureThenCut(repo: string, checks: string, cutGit: DiscardGit, cutDelete?: (p: string) => Promise<void>) {
  const lease = await openNodeCheckWorktree({
    git: cutGit, repoPath: repo, commit: git(repo, "rev-parse", BRANCH).trim(), root: checks, taskId: "8e9c2873-test",
    resolveHead: async (cwd) => git(cwd, "rev-parse", "HEAD").trim(),
    discard: cutDelete ? { deleteTree: cutDelete } : undefined,
  });
  expect(lease).not.toBeNull();
  // The pre-review checks ran here: the tree is whole and clean.
  expect(git(lease!.cwd, "status", "--porcelain").trim()).toBe("");
  await lease!.release();
}

async function land(repo: string) {
  const am = createTaskAutoMerge({ resolveTaskMerge: () => ({ repoPath: repo, branch: BRANCH, defaultBranch: "main" }) });
  return am.tryMerge("8e9c2873", "Node delivery");
}

describe("a node check checkout cut by a shutdown does not block the land", () => {
  test("cut while git deletes the tree in place", async () => {
    const { repo, checks } = repoWithNodeBranch();
    const cut: DiscardGit = async (cwd, args) => {
      if (args[0] === "worktree" && args[1] === "remove") {
        // The reaped `git worktree remove --force`: half the tree gone, still registered.
        const tree = args[args.length - 1]!;
        if (existsSync(tree)) { deleteHalf(tree); return { code: 137 }; }
      }
      return realGit(cwd, args);
    };

    await measureThenCut(repo, checks, cut);

    expect(listed(repo)).toHaveLength(1);
    const res = await land(repo);
    expect(res.status).toBe("merged");
    expect(git(repo, "merge-base", "--is-ancestor", BRANCH, "main")).toBe("");
  }, WITH_REAL_GIT);

  test("cut while the moved-aside copy is deleted", async () => {
    const { repo, checks } = repoWithNodeBranch();
    const killed = async (p: string) => { deleteHalf(p); throw new Error("SIGKILL"); };

    await measureThenCut(repo, checks, realGit, killed);

    expect(listed(repo)).toHaveLength(1);
    const res = await land(repo);
    expect(res.status).toBe("merged");
    // A card that lands is never measured again: nothing reopens its run
    // folder, so what the cut left behind waits for the next boot sweep.
    const pool = createNodeCheckWorktrees({ git: realGit, root: checks, resolveHead: headOf });
    await pool.sweep();
    expect(readdirSync(checks)).toEqual([]);
  }, WITH_REAL_GIT);

  test("cut between the move and the prune", async () => {
    const { repo, checks } = repoWithNodeBranch();
    let pruned = 0;
    const cut: DiscardGit = async (cwd, args) => {
      // The release's own prune never runs: the process died right after the rename.
      if (args[0] === "worktree" && args[1] === "prune" && ++pruned === 2) return { code: 137 };
      return realGit(cwd, args);
    };

    await measureThenCut(repo, checks, cut);

    const res = await land(repo);
    expect(res.status).toBe("merged");
    expect(listed(repo)).toHaveLength(1);
  }, WITH_REAL_GIT);
});

describe("the measure is pinned to the delivered commit, not to the branch tip", () => {
  test("HEAD stays on the delivered commit even if the branch advances during the measure", async () => {
    const { repo, checks } = repoWithNodeBranch();
    const deliveredCommit = git(repo, "rev-parse", BRANCH).trim();

    const lease = await openNodeCheckWorktree({
      git: realGit, repoPath: repo, commit: deliveredCommit, root: checks, taskId: "race-test",
      resolveHead: async (cwd) => git(cwd, "rev-parse", "HEAD").trim(),
    });
    expect(lease).not.toBeNull();

    // The branch moves on while the measure is in flight: a new delivery, or the land's own realign.
    git(repo, "switch", "-q", BRANCH);
    writeFileSync(join(repo, "server", "second-delivery.txt"), "second delivery\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "second node delivery");
    git(repo, "switch", "-q", "main");
    expect(git(repo, "rev-parse", BRANCH).trim()).not.toBe(deliveredCommit);

    expect(await lease!.head()).toBe(deliveredCommit);
    expect(existsSync(join(lease!.cwd, "server", "second-delivery.txt"))).toBe(false);
    await lease!.release();
  }, WITH_REAL_GIT);
});

describe("a reattached node check checkout follows the realign", () => {
  test("opened on A, reattached on B: head() is B", async () => {
    const { repo, checks } = repoWithNodeBranch();
    const commitA = git(repo, "rev-parse", BRANCH).trim();
    const lease = await openNodeCheckWorktree({
      git: realGit, repoPath: repo, commit: commitA, root: checks, taskId: "reattach-test",
      resolveHead: async (cwd) => git(cwd, "rev-parse", "HEAD").trim(),
    });
    expect(lease).not.toBeNull();
    // The pre-check realign merges main into the card branch: B is that merge.
    git(repo, "switch", "-q", BRANCH);
    git(repo, "merge", "-q", "--no-edit", "main");
    git(repo, "switch", "-q", "main");
    const commitB = git(repo, "rev-parse", BRANCH).trim();
    expect(commitB).not.toBe(commitA);
    expect(await lease!.head()).toBe(commitA);

    expect(await lease!.reattach!(commitB)).toBe(true);
    expect(await lease!.head()).toBe(commitB);
    await lease!.release();
  }, WITH_REAL_GIT);
});

describe("the meter recreates the checkout from the planted branch when the commit itself is unresolvable", () => {
  test("a commit this checkout cannot resolve falls back to the branch tip (90cd0fcd)", async () => {
    const { repo, checks } = repoWithNodeBranch();

    const lease = await openNodeCheckWorktree({
      git: realGit, repoPath: repo, commit: "0".repeat(40), branch: BRANCH, root: checks, taskId: "90cd0fcd-test",
      resolveHead: async (cwd) => git(cwd, "rev-parse", "HEAD").trim(),
    });

    expect(lease).not.toBeNull();
    expect(await lease!.head()).toBe(git(repo, "rev-parse", BRANCH).trim());
    await lease!.release();
  }, WITH_REAL_GIT);

  test("without a branch to fall back on, an unresolvable commit still gives up", async () => {
    const { repo, checks } = repoWithNodeBranch();

    const lease = await openNodeCheckWorktree({
      git: realGit, repoPath: repo, commit: "0".repeat(40), root: checks, taskId: "90cd0fcd-test",
      resolveHead: async (cwd) => git(cwd, "rev-parse", "HEAD").trim(),
    });

    expect(lease).toBeNull();
  }, WITH_REAL_GIT);
});

describe("a planted branch already checked out elsewhere does not stop the node check", () => {
  test("the main checkout sitting on the branch does not block a detached measure", async () => {
    const { repo, checks } = repoWithNodeBranch();
    // The planted branch is already checked out in the project's own checkout:
    // `git worktree add <branch>` would refuse this, but a detached checkout on
    // the delivered COMMIT never claims the branch, so it is never refused.
    git(repo, "switch", "-q", BRANCH);
    const commit = git(repo, "rev-parse", BRANCH).trim();

    const lease = await openNodeCheckWorktree({
      git: realGit, repoPath: repo, commit, root: checks, taskId: "90cd0fcd-test",
      resolveHead: async (cwd) => git(cwd, "rev-parse", "HEAD").trim(),
    });

    expect(lease).not.toBeNull();
    expect(git(lease!.cwd, "rev-parse", "HEAD").trim()).toBe(commit);
    await lease!.release();
  }, WITH_REAL_GIT);
});

describe("a detached node check checkout still reaches a measured CI row", () => {
  test("awaitCiEvidence falls back to the planted branch instead of NOT MEASURED", async () => {
    const { repo, checks } = repoWithNodeBranch();
    const commit = git(repo, "rev-parse", BRANCH).trim();

    const lease = await openNodeCheckWorktree({
      git: realGit, repoPath: repo, commit, root: checks, taskId: "awaitci-test",
      resolveHead: async (cwd) => git(cwd, "rev-parse", "HEAD").trim(),
    });
    expect(lease).not.toBeNull();
    // The checkout is really detached: the symbolic-ref githubPort().branch
    // uses finds nothing on its own, same as the production reader.
    expect(await githubPort().branch(lease!.cwd)).toEqual({ ok: false, error: expect.any(String) });

    // A fake `branch` that answers "topics/card" regardless of `cwd` would
    // never notice a missing fallback: the real git reader is the one that
    // actually fails on a detached HEAD, same as production.
    const { port, calls } = fakePort({
      branch: (cwd) => githubPort().branch(cwd),
      runs: async () => ({ ok: true, value: [run({ head_sha: commit })] }),
    });
    const row = (await awaitCiEvidence(
      { cwd: lease!.cwd, sha: commit, taskId: "awaitci-test", checks: [E2E_CI_CHECK], branch: BRANCH },
      { port, ...fakeClock(), stopping: () => false },
    ))[0]!;

    expect(row.notMeasured).toBeFalsy();
    expect(row.ok).toBe(true);
    expect(calls.push).toEqual([{ sha: commit, branch: BRANCH, lease: undefined }]);
    await lease!.release();
  }, WITH_REAL_GIT);
});

/** Every path `git worktree list` still shows for `repo`, the main checkout included. */
function listed(repo: string): string[] {
  return git(repo, "worktree", "list", "--porcelain").split("\n")
    .filter((l) => l.startsWith("worktree ")).map((l) => l.slice("worktree ".length).trim());
}

/** A checkout of its own branch for card `id`, as the meter opens it. */
function checkoutFor(repo: string, checks: string, id: string): string {
  const path = join(checks, id);
  git(repo, "branch", `topics/card-${id}`, BRANCH);
  git(repo, "worktree", "add", "-q", path, `topics/card-${id}`);
  return path;
}

const headOf = async (cwd: string) => git(cwd, "rev-parse", "HEAD").trim();

describe("no node check checkout outlives the server that opened it", () => {
  test("the boot sweep removes what a dead process left, from the disk and from git", async () => {
    const { repo, checks } = repoWithNodeBranch();
    // The process died mid-measure: whole, clean, registered on the card branch.
    checkoutFor(repo, checks, "aaaaaaaa");
    // A restart cut the release after its rename: a copy aside, a registration pointing nowhere.
    const cut = checkoutFor(repo, checks, "bbbbbbbb");
    renameSync(cut, `${cut}.discarded-4242-x1`);
    // The macOS $TMPDIR cleaner emptied it after three days: no `.git` file, files half gone.
    const emptied = checkoutFor(repo, checks, "cccccccc");
    deleteHalf(emptied);
    unlinkSync(join(emptied, ".git"));
    expect(listed(repo)).toHaveLength(4);

    const pool = createNodeCheckWorktrees({ git: realGit, root: checks, resolveHead: headOf });
    const gone = await pool.sweep();

    expect(gone.map((p) => p.slice(checks.length + 1)).sort()).toEqual(["aaaaaaaa", "bbbbbbbb", "cccccccc"]);
    expect(readdirSync(checks)).toEqual([]);
    expect(listed(repo)).toHaveLength(1);
    // The card branches are free again: nothing holds them checked out.
    expect(git(repo, "branch", "-D", "topics/card-aaaaaaaa")).toContain("Deleted");
  }, WITH_REAL_GIT);

  test("a release cut right after its rename: the copy moved aside goes, and its registration with it", async () => {
    const { repo, checks } = repoWithNodeBranch();
    const cut = checkoutFor(repo, checks, "eeeeeeee");
    renameSync(cut, `${cut}.discarded-4242-x2`);
    expect(listed(repo)).toHaveLength(2);

    const pool = createNodeCheckWorktrees({ git: realGit, root: checks, resolveHead: headOf });
    await pool.sweep();

    expect(readdirSync(checks)).toEqual([]);
    expect(listed(repo)).toHaveLength(1);
  }, WITH_REAL_GIT);

  test("a checkout this process holds survives the sweep, even one opened in the same instant", async () => {
    const { repo, checks } = repoWithNodeBranch();
    const pool = createNodeCheckWorktrees({ git: realGit, root: checks, resolveHead: headOf });
    // The previous process left this card's folder and another one; neither
    // one's name is a run folder, so they are both stale, even the one
    // sharing the card id the new measure below is about to open.
    checkoutFor(repo, checks, "dddddddd");
    const leftover = join(checks, "8e9c2873");
    mkdirSync(leftover);
    writeFileSync(join(leftover, "stale.txt"), "left by a dead process\n");

    // A node delivery reported right after boot: the measure opens while the sweep runs.
    const [lease, gone] = await Promise.all([
      pool.open({ repoPath: repo, commit: git(repo, "rev-parse", BRANCH).trim(), taskId: "8e9c2873-test" }),
      pool.sweep(),
    ]);

    expect(gone.map((p) => p.slice(checks.length + 1)).sort()).toEqual(["8e9c2873", "dddddddd"]);
    expect(lease).not.toBeNull();
    // Its own run folder, not the stale one sharing the card prefix.
    expect(basename(lease!.cwd)).not.toBe("8e9c2873");
    expect(basename(lease!.cwd).startsWith("8e9c2873-")).toBe(true);
    expect(existsSync(join(lease!.cwd, "server", "delivered.txt"))).toBe(true);
    expect(git(lease!.cwd, "status", "--porcelain").trim()).toBe("");
    expect(await pool.sweep()).toEqual([]);
    expect(listed(repo)).toHaveLength(2);

    await lease!.release();
    expect(readdirSync(checks)).toEqual([]);
    expect(listed(repo)).toHaveLength(1);
  }, WITH_REAL_GIT);

  test("two measures of the same card overlap without either one losing its folder", async () => {
    const { repo, checks } = repoWithNodeBranch();
    const pool = createNodeCheckWorktrees({ git: realGit, root: checks, resolveHead: headOf });

    const [first, second] = await Promise.all([
      pool.open({ repoPath: repo, commit: git(repo, "rev-parse", BRANCH).trim(), taskId: "3d189f49-test" }),
      pool.open({ repoPath: repo, commit: git(repo, "rev-parse", BRANCH).trim(), taskId: "3d189f49-test" }),
    ]);

    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    // The bug: both runs computed the same path, so the second one's
    // pre-add discard deleted the folder the first one was still using.
    expect(first!.cwd).not.toBe(second!.cwd);
    expect(existsSync(first!.cwd)).toBe(true);
    expect(existsSync(second!.cwd)).toBe(true);
    expect(git(first!.cwd, "status", "--porcelain").trim()).toBe("");
    expect(git(second!.cwd, "status", "--porcelain").trim()).toBe("");

    await first!.release();
    expect(existsSync(second!.cwd)).toBe(true);
    expect(git(second!.cwd, "status", "--porcelain").trim()).toBe("");
    await second!.release();
    expect(readdirSync(checks)).toEqual([]);
  }, WITH_REAL_GIT);

  test("an open waits for the boot sweep's git, so a prune cannot pull the ground from under its add", async () => {
    const { repo, checks } = repoWithNodeBranch();
    checkoutFor(repo, checks, "ffffffff");
    const events: string[] = [];
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    let held = false;
    const traced: DiscardGit = async (cwd, args) => {
      const name = `${args[0]} ${args[1]}`;
      events.push(`start ${name}`);
      // The sweep's prune is held: in production it is a process that runs beside whatever starts meanwhile.
      if (name === "worktree prune" && !held) { held = true; await gate; }
      const out = await realGit(cwd, args);
      events.push(`end ${name}`);
      return out;
    };
    const pool = createNodeCheckWorktrees({ git: traced, birthBin: null, root: checks, resolveHead: headOf });

    const swept = pool.sweep();
    const opened = pool.open({ repoPath: repo, commit: git(repo, "rev-parse", BRANCH).trim(), taskId: "8e9c2873-test" });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(events).not.toContain("start worktree add");
    openGate();
    const [gone, lease] = await Promise.all([swept, opened]);

    expect(gone.map((p) => p.slice(checks.length + 1))).toEqual(["ffffffff"]);
    expect(lease).not.toBeNull();
    expect(events.indexOf("start worktree add")).toBeGreaterThan(events.indexOf("end worktree prune"));
    await lease!.release();
    expect(listed(repo)).toHaveLength(1);
  }, WITH_REAL_GIT);

  test("a worktree add killed half-way leaves nothing behind, and the card opens again", async () => {
    const { repo, checks } = repoWithNodeBranch();
    let killed = false;
    const killAdd: DiscardGit = async (cwd, args) => {
      const out = await realGit(cwd, args);
      if (args[0] === "worktree" && args[1] === "add" && !killed) {
        // SIGKILL mid-checkout: half the files written, and the registration
        // still "locked initializing", which git removes only when the add ends.
        killed = true;
        const tree = args.find((a, i) => i >= 2 && !a.startsWith("-"))!;
        deleteHalf(tree);
        writeFileSync(join(repo, ".git", "worktrees", basename(tree), "locked"), "initializing\n");
        return { code: 137 };
      }
      return out;
    };
    const pool = createNodeCheckWorktrees({ git: killAdd, birthBin: null, root: checks, resolveHead: headOf });

    expect(await pool.open({ repoPath: repo, commit: git(repo, "rev-parse", BRANCH).trim(), taskId: "082df06d-test" })).toBeNull();

    expect(readdirSync(checks)).toEqual([]);
    expect(listed(repo)).toHaveLength(1);
    const again = await pool.open({ repoPath: repo, commit: git(repo, "rev-parse", BRANCH).trim(), taskId: "082df06d-test" });
    expect(again).not.toBeNull();
    expect(git(again!.cwd, "status", "--porcelain").trim()).toBe("");
    await again!.release();
  }, WITH_REAL_GIT);

  test("the boot sweep of a test server never reaches production's checkouts", async () => {
    const { repo, checks } = repoWithNodeBranch();
    // Each server's worktree root derives from its own Topics home, so the checkouts of an e2e server and of
    // production are in different folders even though both live under `_scratch/node-checks`.
    const prodRoot = nodeCheckRoot(join(checks, "..", "prod-home", "worktrees"));
    const e2eRoot = nodeCheckRoot(join(checks, "..", "e2e-home", "worktrees"));
    expect(prodRoot).toBe(join(checks, "..", "prod-home", "worktrees", "_scratch", "node-checks"));
    expect(e2eRoot).not.toBe(prodRoot);

    const prod = createNodeCheckWorktrees({ git: realGit, root: prodRoot, resolveHead: headOf });
    const lease = await prod.open({ repoPath: repo, commit: git(repo, "rev-parse", BRANCH).trim(), taskId: "8e9c2873-test" });
    expect(lease).not.toBeNull();

    const e2e = createNodeCheckWorktrees({ git: realGit, root: e2eRoot, resolveHead: headOf });
    expect(await e2e.sweep()).toEqual([]);

    expect(git(lease!.cwd, "status", "--porcelain").trim()).toBe("");
    expect(listed(repo)).toHaveLength(2);
    await lease!.release();
  }, WITH_REAL_GIT);
});

/**
 * card a9093b8e (28/11): a server restart between a pre-review realign and
 * `recapture` leaves `deliveryCommit` on the row stale — the branch tip moved
 * on, the row did not. The checkout must follow the tip when it is actually
 * ahead of the row's commit, and stay on the row's commit for every other
 * case (nothing moved, git cannot tell, or the row is somehow ahead).
 */
describe("resolveNodeCheckoutTarget: which commit a node checkout opens on", () => {
  test("the branch tip moved past deliveryCommit: follow it", async () => {
    const target = await resolveNodeCheckoutTarget(
      { resolveCommit: async () => "bbbbbbb2", isAncestor: async () => true },
      "/repo", "topics/x", "aaaaaaa1",
    );
    expect(target).toBe("bbbbbbb2");
  });

  test("tip equals the delivered commit: nothing to follow", async () => {
    const target = await resolveNodeCheckoutTarget(
      { resolveCommit: async () => "aaaaaaa1", isAncestor: async () => { throw new Error("must not be asked"); } },
      "/repo", "topics/x", "aaaaaaa1",
    );
    expect(target).toBe("aaaaaaa1");
  });

  test("git cannot tell ancestry (null): stay on the row's commit, never guess", async () => {
    const target = await resolveNodeCheckoutTarget(
      { resolveCommit: async () => "bbbbbbb2", isAncestor: async () => null },
      "/repo", "topics/x", "aaaaaaa1",
    );
    expect(target).toBe("aaaaaaa1");
  });

  test("the tip is NOT an ancestor's descendant (a reset, a different history): stay on the row's commit", async () => {
    const target = await resolveNodeCheckoutTarget(
      { resolveCommit: async () => "ccccccc3", isAncestor: async () => false },
      "/repo", "topics/x", "aaaaaaa1",
    );
    expect(target).toBe("aaaaaaa1");
  });

  test("resolving the tip fails: stay on the row's commit", async () => {
    const target = await resolveNodeCheckoutTarget(
      { resolveCommit: async () => { throw new Error("git unreachable"); }, isAncestor: async () => true },
      "/repo", "topics/x", "aaaaaaa1",
    );
    expect(target).toBe("aaaaaaa1");
  });
});

/**
 * card a9093b8e, giro 3: `boot/tasks-router.ts`'s `nodeDeliveryCheckout` wired
 * the restart cure, but its wiring test stubbed the whole closure instead of
 * calling it — the production code never ran under test. These tests call
 * the REAL `openNodeDeliveryCheckout` the router delegates to.
 */
describe("openNodeDeliveryCheckout: the router's own closure, called for real", () => {
  function lease(reattached: string[], head: { current: string }) {
    return {
      cwd: "/fake/checkout",
      head: async () => head.current,
      reattach: async (c: string) => { reattached.push(c); head.current = c; return true; },
      release: async () => {},
    };
  }

  test("restart between the realign and recapture: follows the branch tip, not the stale row commit", async () => {
    const reattached: string[] = [];
    const head = { current: "aaaaaaa1" };
    const opened = await openNodeDeliveryCheckout(
      {
        open: async () => lease(reattached, head),
        resolveCommit: async () => "bbbbbbb2",
        isAncestor: async () => true,
      },
      { repoPath: "/repo", branch: "topics/node", commit: "aaaaaaa1", taskId: "t1" },
    );
    expect(opened).not.toBeNull();
    expect(reattached).toEqual(["bbbbbbb2"]);
    expect(await opened!.head()).toBe("bbbbbbb2");
  });

  test("tip equals the delivered commit: no reattach", async () => {
    const reattached: string[] = [];
    const head = { current: "aaaaaaa1" };
    await openNodeDeliveryCheckout(
      { open: async () => lease(reattached, head), resolveCommit: async () => "aaaaaaa1", isAncestor: async () => true },
      { repoPath: "/repo", branch: "topics/node", commit: "aaaaaaa1", taskId: "t1" },
    );
    expect(reattached).toEqual([]);
  });

  /**
   * The meter's "checkout sparito, lo rifaccio" branch (`node-delivery-meter.ts`)
   * opens a fresh checkout mid-measure when the previous one's folder is gone,
   * calling this same closure again. Each call must resolve the tip and
   * reattach on its own: nothing here may rely on state a single open left behind.
   */
  test("opened twice in a row (the meter's re-open on a missing checkout): both reattach correctly", async () => {
    const deps = { open: async () => lease([], { current: "aaaaaaa1" }), resolveCommit: async () => "bbbbbbb2", isAncestor: async () => true };
    const first = await openNodeDeliveryCheckout(deps, { repoPath: "/repo", branch: "topics/node", commit: "aaaaaaa1", taskId: "t1" });
    const second = await openNodeDeliveryCheckout(deps, { repoPath: "/repo", branch: "topics/node", commit: "aaaaaaa1", taskId: "t1" });
    expect(await first!.head()).toBe("bbbbbbb2");
    expect(await second!.head()).toBe("bbbbbbb2");
  });

  test("the open itself fails: answers null, nothing to reattach", async () => {
    const opened = await openNodeDeliveryCheckout(
      { open: async () => null, resolveCommit: async () => "bbbbbbb2", isAncestor: async () => true },
      { repoPath: "/repo", branch: "topics/node", commit: "aaaaaaa1", taskId: "t1" },
    );
    expect(opened).toBeNull();
  });
});

describe("reuse of a released node checkout (card 677f12d7: fewer GB written per measure)", () => {
  const headOf = async (cwd: string) => git(cwd, "rev-parse", "HEAD").trim();
  const countFiles = (dir: string): number => readdirSync(dir, { withFileTypes: true })
    .reduce((n, e) => (e.name === ".git" ? n : n + (e.isDirectory() ? countFiles(join(dir, e.name)) : 1)), 0);

  test("the second measure reuses the released checkout: same folder, clean tree, on the new commit", async () => {
    const { repo, checks } = repoWithNodeBranch();
    const pool = createNodeCheckWorktrees({ git: realGit, root: checks, resolveHead: headOf, maxIdlePerRepo: 1 });
    const first = git(repo, "rev-parse", BRANCH).trim();
    const a = await pool.open({ repoPath: repo, commit: first, taskId: "aaaaaaaa-1" });
    expect(a).not.toBeNull();
    // What a check leaves behind: an edit, a new file, an ignored build output, a dependency folder.
    writeFileSync(join(a!.cwd, "server", "f0.txt"), "dirtied\n");
    writeFileSync(join(a!.cwd, "stray.txt"), "left by a check\n");
    mkdirSync(join(a!.cwd, "node_modules"), { recursive: true });
    writeFileSync(join(a!.cwd, "node_modules", "kept.txt"), "installed\n");
    const path = a!.cwd;
    await a!.release();
    expect(existsSync(path)).toBe(true);

    const second = git(repo, "rev-parse", "main").trim();
    const b = await pool.open({ repoPath: repo, commit: second, taskId: "bbbbbbbb-2" });
    expect(b!.cwd).toBe(path);
    expect(await b!.head()).toBe(second);
    expect(git(b!.cwd, "status", "--porcelain", "--ignored").split("\n").filter((l) => l && !l.includes("node_modules"))).toEqual([]);
    expect(existsSync(join(b!.cwd, "stray.txt"))).toBe(false);
    expect(existsSync(join(b!.cwd, "node_modules", "kept.txt"))).toBe(true);
    expect(existsSync(join(b!.cwd, "main-moved.txt"))).toBe(true);
    await b!.release();
    await pool.drain();
    expect(readdirSync(checks)).toEqual([]);
  }, WITH_REAL_GIT);

  test("two measures at once never share a checkout, and only one idle checkout is kept per repo", async () => {
    const { repo, checks } = repoWithNodeBranch();
    const pool = createNodeCheckWorktrees({ git: realGit, root: checks, resolveHead: headOf, maxIdlePerRepo: 1 });
    const commit = git(repo, "rev-parse", BRANCH).trim();
    const [a, b] = await Promise.all([
      pool.open({ repoPath: repo, commit, taskId: "aaaaaaaa-1" }),
      pool.open({ repoPath: repo, commit, taskId: "bbbbbbbb-2" }),
    ]);
    expect(a!.cwd).not.toBe(b!.cwd);
    await a!.release();
    await b!.release();
    expect(readdirSync(checks)).toHaveLength(1);
    await pool.drain();
    expect(readdirSync(checks)).toEqual([]);
  }, WITH_REAL_GIT);

  test("a reuse writes only what differs between the two commits, not the whole tree", async () => {
    const { repo, checks } = repoWithNodeBranch();
    const pool = createNodeCheckWorktrees({ git: realGit, root: checks, resolveHead: headOf, maxIdlePerRepo: 1 });
    const a = await pool.open({ repoPath: repo, commit: git(repo, "rev-parse", BRANCH).trim(), taskId: "aaaaaaaa-1" });
    const tracked = countFiles(a!.cwd);
    const before = new Map<string, number>();
    const stamp = (dir: string, into: Map<string, number>) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name === ".git") continue;
        const p = join(dir, e.name);
        if (e.isDirectory()) stamp(p, into); else into.set(p, statSync(p).ino);
      }
    };
    stamp(a!.cwd, before);
    await a!.release();
    const b = await pool.open({ repoPath: repo, commit: git(repo, "rev-parse", "main").trim(), taskId: "bbbbbbbb-2" });
    const after = new Map<string, number>();
    stamp(b!.cwd, after);
    const replaced = [...after].filter(([p, ino]) => before.get(p) !== ino).length;
    // The two commits differ by 2 files; a fresh checkout would have written all of them.
    expect(replaced).toBeLessThanOrEqual(3);
    expect(replaced).toBeLessThan(tracked / 5);
    await b!.release();
    await pool.drain();
  }, WITH_REAL_GIT);

  test("a changed lockfile reinstalls the dependencies; an unchanged one does not", async () => {
    const { repo, checks } = repoWithNodeBranch();
    git(repo, "switch", "-q", "main");
    writeFileSync(join(repo, "package.json"), "{}\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "manifest");
    const withManifest = git(repo, "rev-parse", "HEAD").trim();
    writeFileSync(join(repo, "package.json"), '{"dependencies":{"x":"1"}}\n');
    git(repo, "commit", "-qam", "dep bump");
    const bumped = git(repo, "rev-parse", "HEAD").trim();
    const installs: string[] = [];
    const pool = createNodeCheckWorktrees({ git: realGit, root: checks, resolveHead: headOf, maxIdlePerRepo: 1, install: async (p) => { installs.push(p); } });
    const a = await pool.open({ repoPath: repo, commit: withManifest, taskId: "aaaaaaaa-1" });
    await a!.release();
    const b = await pool.open({ repoPath: repo, commit: withManifest, taskId: "bbbbbbbb-2" });
    expect(installs).toEqual([]);
    await b!.release();
    const c = await pool.open({ repoPath: repo, commit: bumped, taskId: "cccccccc-3" });
    expect(installs).toEqual([c!.cwd]);
    await c!.release();
    await pool.drain();
  }, WITH_REAL_GIT);

  test("an unreachable commit on a kept checkout falls back to a fresh one", async () => {
    const { repo, checks } = repoWithNodeBranch();
    const pool = createNodeCheckWorktrees({ git: realGit, root: checks, resolveHead: headOf, maxIdlePerRepo: 1 });
    const a = await pool.open({ repoPath: repo, commit: git(repo, "rev-parse", BRANCH).trim(), taskId: "aaaaaaaa-1" });
    const old = a!.cwd;
    await a!.release();
    const b = await pool.open({ repoPath: repo, commit: "0".repeat(40), branch: BRANCH, taskId: "bbbbbbbb-2" });
    // The branch is the fallback, as on a fresh checkout.
    expect(b).not.toBeNull();
    expect(await b!.head()).toBe(git(repo, "rev-parse", BRANCH).trim());
    expect(existsSync(old)).toBe(true);
    await b!.release();
    await pool.drain();
  }, WITH_REAL_GIT);
});
