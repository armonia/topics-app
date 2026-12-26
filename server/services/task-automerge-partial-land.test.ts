/**
 * The half land of 17/11, replayed on a real git repo.
 *
 * Card 76d3e2ff ran several node rounds. Each round left a local branch
 * pointing into the card's own history, so the land saw the fix commit as
 * "foreign" (reachable from another branch), cherry-picked only the rest, and
 * closed the card as landed without the fix. The land now refuses a branch
 * whose foreign commits are not on main, naming them, and merges the branch
 * whole once those branches are known to be the card's own.
 *
 * @covers LAND-02
 * @covers LAND-04
 */
import { describe, test, expect, afterEach } from "bun:test";
import { execFileSync } from "child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createTaskAutoMerge, declaredDeliveryFor, landFallout, type AutoMergeDeps } from "./task-automerge";
import type { GithubPort } from "./ci-evidence";
import { cardOwnBranchesOf } from "./card-own-branches";
import { freshDb, svc, PID } from "./tasks-test-db";
import { slackMs } from "../../tests/helpers/time-slack";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const BRANCH = "topics/card";
const ROUND = "topics/round-1";
const WITH_REAL_GIT = slackMs(30_000);

const created: string[] = [];
afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { env: gitEnv(), cwd, stdio: ["ignore", "pipe", "pipe"] }).toString("utf8").trim();
}

function commit(cwd: string, path: string, body: string, message: string): string {
  const abs = join(cwd, path);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, body);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

/** The incident's shape: fix A and B on the card, an earlier round's branch on A, main merged in, then C. */
function incidentRepo(): { repo: string; fixSha: string } {
  const repo = mkdtempSync(join(tmpdir(), "land-partial-"));
  created.push(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "commit.gpgsign", "false");
  commit(repo, "README.md", "root\n", "root");

  git(repo, "switch", "-q", "-c", BRANCH);
  const fixSha = commit(repo, "src/fix.ts", "export const fixed = true;\n", "A: the fix");
  commit(repo, "src/other.ts", "export const other = 1;\n", "B: other change");
  // The previous node round of the same card, left behind as a local branch.
  git(repo, "branch", ROUND, fixSha);

  git(repo, "switch", "-q", "main");
  commit(repo, "main.txt", "main moved\n", "main: unrelated");
  git(repo, "switch", "-q", BRANCH);
  git(repo, "merge", "-q", "--no-ff", "-m", "Merge main into card", "main");
  commit(repo, "tests/spec.ts", "test('fix', () => {});\n", "C: the spec");

  git(repo, "switch", "-q", "main");
  return { repo, fixSha };
}

function landOn(repoPath: string, extra: Partial<AutoMergeDeps> = {}) {
  return createTaskAutoMerge({
    resolveTaskMerge: () => ({ repoPath, branch: BRANCH, defaultBranch: "main" }),
    ...extra,
  });
}

describe("a card branch held in part by its own earlier round", () => {
  test("unknown round branch: refused naming the fix, main untouched; known as own: merged whole", async () => {
    const { repo, fixSha } = incidentRepo();
    const mainBefore = git(repo, "rev-parse", "main");

    const refused = await landOn(repo).tryMerge("t-card", "Card with node rounds");
    if (refused.status !== "skipped") throw new Error(`expected skipped, got ${refused.status}`);
    expect(refused.code).toBe("foreign-commits");
    expect(refused.reason).toContain(git(repo, "rev-parse", "--short", fixSha));
    expect(refused.reason).toContain("A: the fix");
    expect(git(repo, "rev-parse", "main")).toBe(mainBefore);
    expect(git(repo, "status", "--porcelain")).toBe("");

    const landed = await landOn(repo, { ownBranches: () => [ROUND] }).tryMerge("t-card", "Card with node rounds");
    expect(landed.status).toBe("merged");
    expect(git(repo, "rev-parse", "main")).not.toBe(mainBefore);
    // Every file of the card is on main, the fix included.
    expect(git(repo, "diff", "main", BRANCH, "--", "src/fix.ts", "src/other.ts", "tests/spec.ts")).toBe("");
  }, WITH_REAL_GIT);
});

/**
 * 20/12: three cards were refused as carrying commits reachable from other
 * branches. Those branches were the card's own earlier deliveries: the node
 * re-delivered the same commits under a new branch name and the old one stayed.
 */
describe("a card re-delivered on a new branch while the old one is still around", () => {
  function redeliveryRepo(): { repo: string; origin: string } {
    const { repo } = incidentRepo();
    const origin = mkdtempSync(join(tmpdir(), "land-origin-"));
    created.push(origin);
    git(origin, "init", "-q", "--bare", "-b", "main");
    git(repo, "remote", "add", "origin", origin);
    git(repo, "push", "-q", "origin", "main", ROUND);
    return { repo, origin };
  }

  const declared = (task: { deliveryBranch: string | null; priorBranch?: string | null; pastDeliveryBranches?: string[] }) =>
    declaredDeliveryFor({
      getTask: () => ({ projectId: "p", ...task }),
      resolveRepoPath: () => null,
    });

  test("the earlier branch is registered as past delivery: the land merges the new branch whole", async () => {
    const { repo } = redeliveryRepo();
    const mainBefore = git(repo, "rev-parse", "main");
    const land = landOn(repo, {
      declaredDelivery: (id) => {
        const d = declared({ deliveryBranch: BRANCH, pastDeliveryBranches: [ROUND] })(id);
        return d ? { ...d, repoPath: repo } : d;
      },
    });
    const landed = await land.tryMerge("t-card", "Card re-delivered");
    expect(landed.status).toBe("merged");
    expect(git(repo, "rev-parse", "main")).not.toBe(mainBefore);
    expect(git(repo, "diff", "main", BRANCH, "--", "src/fix.ts", "src/other.ts", "tests/spec.ts")).toBe("");
  }, WITH_REAL_GIT);

  test("a branch of ANOTHER card holding a commit of this one stays refused", async () => {
    const { repo } = redeliveryRepo();
    const mainBefore = git(repo, "rev-parse", "main");
    const land = landOn(repo, {
      declaredDelivery: (id) => {
        const d = declared({ deliveryBranch: BRANCH, pastDeliveryBranches: ["topics/unrelated"] })(id);
        return d ? { ...d, repoPath: repo } : d;
      },
    });
    const refused = await land.tryMerge("t-card", "Card re-delivered");
    if (refused.status !== "skipped") throw new Error(`expected skipped, got ${refused.status}`);
    expect(refused.code).toBe("foreign-commits");
    expect(git(repo, "rev-parse", "main")).toBe(mainBefore);
  }, WITH_REAL_GIT);
});

/**
 * The branches that refused the 20/12 lands were never registered on the card
 * (`claude/card-<id8>-<suffix>`: rounds whose delivery did not enter review), so the
 * registered pointers cannot cover them. The node's naming ties them to the card.
 */
describe("an unregistered round branch named after the card", () => {
  const CARD_ID = "c31f524e-1111-2222-3333-444444444444";

  test("the card's own `claude/card-<id8>-*` branch is not another branch: merged whole", async () => {
    const { repo } = incidentRepo();
    git(repo, "branch", "-m", ROUND, "claude/card-c31f524e-ab12");
    const mainBefore = git(repo, "rev-parse", "main");
    const landed = await landOn(repo).tryMerge(CARD_ID, "Card with an unregistered round");
    expect(landed.status).toBe("merged");
    expect(git(repo, "rev-parse", "main")).not.toBe(mainBefore);
  }, WITH_REAL_GIT);

  test("the same name with another card's id stays refused", async () => {
    const { repo } = incidentRepo();
    git(repo, "branch", "-m", ROUND, "claude/card-aaaaaaaa-ab12");
    const mainBefore = git(repo, "rev-parse", "main");
    const refused = await landOn(repo).tryMerge(CARD_ID, "Card with a foreign branch");
    if (refused.status !== "skipped") throw new Error(`expected skipped, got ${refused.status}`);
    expect(refused.code).toBe("foreign-commits");
    expect(git(repo, "rev-parse", "main")).toBe(mainBefore);
  }, WITH_REAL_GIT);
});

/**
 * The production wiring, end to end: the task service registers the branch of a round as soon as
 * a node reports it (delivered or not), `cardOwnBranchesOf` is what `preview-delivery` hands the
 * land as `ownBranches`, and the land reads it. The branch is born outside any delivery pointer.
 */
describe("a round branch registered by the node report, read through the production wiring", () => {
  function wiredLand(repo: string, s: ReturnType<typeof svc>, attemptBranches: string[] = []) {
    return landOn(repo, {
      ownBranches: (id) => cardOwnBranchesOf({
        getTask: (t) => s.get(t)?.task,
        attemptBranches: () => attemptBranches,
        worktreeBranch: () => null,
        sessionKeyOfTopic: () => null,
        childBranchesOf: () => [],
      }, id),
    });
  }

  test("an attempt branch with no delivery does not refuse the land", async () => {
    const { repo } = incidentRepo();
    const s = svc(freshDb());
    const task = s.create({ projectId: PID, text: "x" });
    s.rememberAttemptBranch(task.id, ROUND);
    const mainBefore = git(repo, "rev-parse", "main");
    const landed = await wiredLand(repo, s).tryMerge(task.id, "Card with an empty round");
    expect(landed.status).toBe("merged");
    expect(git(repo, "rev-parse", "main")).not.toBe(mainBefore);
  }, WITH_REAL_GIT);

  test("a branch born outside the board, never registered, stays refused", async () => {
    const { repo } = incidentRepo();
    const s = svc(freshDb());
    const task = s.create({ projectId: PID, text: "x" });
    s.rememberAttemptBranch(task.id, "topics/some-other-round");
    const mainBefore = git(repo, "rev-parse", "main");
    const refused = await wiredLand(repo, s).tryMerge(task.id, "Card with a stray branch");
    if (refused.status !== "skipped") throw new Error(`expected skipped, got ${refused.status}`);
    expect(refused.code).toBe("foreign-commits");
    expect(git(repo, "rev-parse", "main")).toBe(mainBefore);
  }, WITH_REAL_GIT);

  test("registering the same branch twice, or the live delivery branch, adds nothing", () => {
    const s = svc(freshDb());
    const task = s.create({ projectId: PID, text: "x" });
    s.rememberAttemptBranch(task.id, ROUND);
    s.rememberAttemptBranch(task.id, ROUND);
    s.recordDelivery({ taskId: task.id, branch: BRANCH, commit: "c1" });
    s.rememberAttemptBranch(task.id, BRANCH);
    expect(s.get(task.id)!.task.pastDeliveryBranches).toEqual([ROUND]);
    expect(s.get(task.id)!.task.deliveryBranch).toBe(BRANCH);
  });
});

/**
 * 26/12: «which commits are this card's?». A train or group branch that merged
 * the card is not their author, and an approved card with a green pull request
 * is never sent back to its agent for that question.
 */

/** `main` checked out, and `topics/card` with two commits of its own. */
function cardRepo(): string {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "land-integrator-")));
  created.push(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "t");
  git(repo, "config", "user.email", "t@t");
  commit(repo, "base.txt", "base.txt\n", "add base.txt");
  git(repo, "switch", "-q", "-c", "topics/card");
  commit(repo, "one.txt", "one.txt\n", "add one.txt");
  commit(repo, "two.txt", "two.txt\n", "add two.txt");
  git(repo, "switch", "-q", "main");
  return repo;
}

/** A branch off `main` that merges the card and another one, the shape of `train/26-12`. */
function trainBranch(repo: string): void {
  git(repo, "switch", "-q", "-c", "train/x", "main");
  git(repo, "merge", "-q", "--no-ff", "-m", "Merge card", "topics/card");
  commit(repo, "train.txt", "train.txt\n", "add train.txt");
  git(repo, "switch", "-q", "main");
}

/** A green, open pull request on the card's tip, and a GitHub that answers `status` to the land. */
function greenPr(head: string, status: "queued" | "no-pr"): Partial<AutoMergeDeps> & { asked: string[] } {
  const asked: string[] = [];
  const port = {
    repo: async () => ({ ok: true, value: "o/r" }),
    openPullRequest: async () => ({ ok: true, value: { number: 7, url: "u", headRefOid: head } }),
    pullRequestState: async () => ({ ok: true, value: { isDraft: false, merged: false, mergeCommit: null, checksGreen: true } }),
  } as unknown as GithubPort;
  return {
    asked,
    githubPort: () => port,
    landViaPullRequest: async (input) => {
      asked.push(input.expectedHead);
      return status === "queued" ? { status: "queued", pr: 7 } : { status: "no-pr" };
    },
  };
}

const landApproved = (repo: string, over: Partial<AutoMergeDeps> = {}) =>
  createTaskAutoMerge({
    resolveTaskMerge: () => ({ repoPath: repo, branch: BRANCH, defaultBranch: "main" }),
    cardPullRequest: async () => ({ ok: true, value: null }),
    githubPort: () => ({ repo: async () => ({ ok: false, error: "no GitHub" }) }) as unknown as GithubPort,
    staticGates: async () => null,
    ...over,
  }).tryMerge("t1", "a card");

describe("land of a card a train branch already merged", () => {
  test("its commits stay its own and it lands", async () => {
    const repo = cardRepo();
    trainBranch(repo);
    const res = await landApproved(repo);
    expect(res.status).toBe("merged");
    expect(git(repo, "log", "--format=%s", "main")).toContain("add two.txt");
    expect(git(repo, "log", "--format=%s", "main")).not.toContain("add train.txt");
  });

  test("with a pull request and a merge queue it goes in the queue", async () => {
    const repo = cardRepo();
    trainBranch(repo);
    const tip = git(repo, "rev-parse", "topics/card");
    const pr = greenPr(tip, "queued");
    const res = await landApproved(repo, pr);
    expect(res.status === "skipped" && res.code).toBe("pull-request-waiting-ci");
    expect(pr.asked).toEqual([tip]);
  });
});

describe("open, green, approved pull request: never back to the agent over whose commits these are", () => {
  /** Another branch born from the card: by ancestry the card has no commit of its own left. */
  const bornFromTip = (repo: string) => git(repo, "branch", "topics/child", "topics/card");
  /** Born from the card's first commit: the card is mixed, and that commit is not on main. */
  const bornHalfway = (repo: string) => git(repo, "branch", "topics/child", "topics/card~1");

  for (const [name, shape, code] of [["no commit left", bornFromTip, "unisolable"], ["part of them left", bornHalfway, "foreign-commits"]] as const) {
    test(`${name}: without a pull request it is refused, with one it goes to the merge queue`, async () => {
      const repo = cardRepo();
      shape(repo);
      const refused = await landApproved(repo);
      expect(refused.status === "skipped" && refused.code).toBe(code);

      const tip = git(repo, "rev-parse", "topics/card");
      const before = git(repo, "rev-parse", "main");
      const pr = greenPr(tip, "queued");
      const res = await landApproved(repo, pr);
      expect(res.status === "skipped" && res.code).toBe("pull-request-waiting-ci");
      expect(pr.asked).toEqual([tip]);
      expect(git(repo, "rev-parse", "main")).toBe(before);
    });

    test(`${name}: a pull request GitHub does not take is not merged locally, and the card stays in review`, async () => {
      const repo = cardRepo();
      shape(repo);
      const before = git(repo, "rev-parse", "main");
      const res = await landApproved(repo, greenPr(git(repo, "rev-parse", "topics/card"), "no-pr"));
      expect(res.status === "skipped" && res.code).toBe("pull-request-land-failed");
      expect(landFallout(res.status === "skipped" ? res.code : undefined).status).toBe("review");
      expect(git(repo, "rev-parse", "main")).toBe(before);
    });
  }

  test("main moved, so the land realigns the branch: the pull request's head is what lands", async () => {
    const repo = cardRepo();
    bornFromTip(repo);
    const tip = git(repo, "rev-parse", "topics/card");
    commit(repo, "later.txt", "later.txt\n", "add later.txt");
    const pr = greenPr(tip, "queued");
    const res = await landApproved(repo, pr);
    expect(res.status === "skipped" && res.code).toBe("pull-request-waiting-ci");
    expect(pr.asked).toEqual([tip]);
  });
});
