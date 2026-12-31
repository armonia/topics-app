/** The board publishes the card's branch under its own name.  @covers KANBAN-141 @covers KANBAN-142 */
import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import type { GithubPort } from "./ci-evidence";
import type { GitRunner } from "../../scripts/lib/git/own-commits";
import { openDraftPullRequest, publishDeliveryBranch, publishedByOrigin, resetPublishCachesForTests } from "./publish-delivery-branch";

const sh = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, env: gitEnv() });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
};

describe("publishDeliveryBranch against a real origin", () => {
  let dir: string; let origin: string; let repo: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "publish-"));
    origin = join(dir, "origin.git"); repo = join(dir, "repo");
    sh(dir, "init", "--bare", "-b", "main", origin);
    sh(dir, "clone", origin, repo);
    writeFileSync(join(repo, "a"), "1");
    sh(repo, "add", "."); sh(repo, "commit", "-m", "base"); sh(repo, "push", "origin", "HEAD:main");
    sh(repo, "fetch", "origin");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("a local-only branch with commits is pushed under its own name", async () => {
    sh(repo, "checkout", "-b", "topics/card-a");
    writeFileSync(join(repo, "b"), "2"); sh(repo, "add", "."); sh(repo, "commit", "-m", "work");
    expect(sh(origin, "branch", "--list", "topics/card-a")).toBe("");
    expect((await publishDeliveryBranch(repo, "topics/card-a", "github", undefined, undefined, async () => ({ ok: true, url: "" }))).refusal).toBeNull();
    expect(sh(origin, "rev-parse", "topics/card-a")).toBe(sh(repo, "rev-parse", "topics/card-a"));
  });

  test("a branch with nothing beyond main is not pushed", async () => {
    sh(repo, "checkout", "main");
    sh(repo, "branch", "topics/empty");
    expect((await publishDeliveryBranch(repo, "topics/empty")).refusal).toBeNull();
    expect(sh(origin, "branch", "--list", "topics/empty")).toBe("");
  });

  test("a push origin refuses comes back as a reason", async () => {
    sh(repo, "checkout", "-b", "topics/card-b", "main");
    writeFileSync(join(repo, "c"), "3"); sh(repo, "add", "."); sh(repo, "commit", "-m", "more");
    sh(origin, "config", "receive.hideRefs", "refs/heads/topics/card-b");
    const { refusal: reason } = await publishDeliveryBranch(repo, "topics/card-b");
    expect(reason).toContain("could not publish");
    expect(reason).toContain("topics/card-b");
    sh(origin, "config", "--unset", "receive.hideRefs");
  });

  test("no origin remote: nothing to refuse", async () => {
    const solo = join(dir, "solo");
    sh(dir, "init", "-b", "main", solo);
    expect((await publishDeliveryBranch(solo, "main")).refusal).toBeNull();
  });

  test("the pull request of the pushed branch is returned for the card", async () => {
    sh(repo, "checkout", "-b", "topics/card-c", "main");
    writeFileSync(join(repo, "d"), "4"); sh(repo, "add", "."); sh(repo, "commit", "-m", "pr");
    const out = await publishDeliveryBranch(repo, "topics/card-c", "github", undefined, undefined, async () => ({ ok: true, url: "https://example.test/pull/7" }));
    expect(out).toEqual({ refusal: null, prUrl: "https://example.test/pull/7" });
  });

  test("a pull request that cannot be opened refuses the review", async () => {
    sh(repo, "checkout", "-b", "topics/card-d", "main");
    writeFileSync(join(repo, "e"), "5"); sh(repo, "add", "."); sh(repo, "commit", "-m", "pr2");
    const out = await publishDeliveryBranch(repo, "topics/card-d", "github", undefined, undefined, async () => ({ ok: false, error: "gh: not logged in" }));
    expect(out.refusal).toContain("pull request could not be opened");
  });

  test("publish-script: the commit must be on the local main, and the branch is never pushed", async () => {
    sh(repo, "checkout", "-b", "topics/card-e", "main");
    writeFileSync(join(repo, "f"), "6"); sh(repo, "add", "."); sh(repo, "commit", "-m", "off main");
    const out = await publishDeliveryBranch(repo, "topics/card-e", "publish-script");
    expect(out.refusal).toContain("not on the local main");
    expect(sh(origin, "branch", "--list", "topics/card-e")).toBe("");
    sh(repo, "checkout", "main"); sh(repo, "merge", "--ff-only", "topics/card-e");
    expect((await publishDeliveryBranch(repo, "topics/card-e", "publish-script")).refusal).toBeNull();
  });

  test("none: nothing is checked", async () => {
    sh(repo, "checkout", "-b", "topics/card-f", "main");
    writeFileSync(join(repo, "g"), "7"); sh(repo, "add", "."); sh(repo, "commit", "-m", "free");
    expect((await publishDeliveryBranch(repo, "topics/card-f", "none")).refusal).toBeNull();
    expect(sh(origin, "branch", "--list", "topics/card-f")).toBe("");
  });

  test("a branch that exists neither locally nor on origin refuses the review", async () => {
    const out = await publishDeliveryBranch(repo, "topics/ghost");
    expect(out.refusal).toContain("neither in this checkout nor on origin");
  });

  test("a recorded delivery commit that origin does not have refuses, one it has passes", async () => {
    sh(repo, "checkout", "-b", "topics/card-g", "main");
    writeFileSync(join(repo, "h"), "8"); sh(repo, "add", "."); sh(repo, "commit", "-m", "first");
    const first = sh(repo, "rev-parse", "HEAD");
    const ok = async () => ({ ok: true as const, url: "" });
    expect((await publishDeliveryBranch(repo, "topics/card-g", "github", undefined, undefined, ok, first)).refusal).toBeNull();
    // A commit made after the push, never published: the card recorded it, origin lacks it.
    writeFileSync(join(repo, "i"), "9"); sh(repo, "add", "."); sh(repo, "commit", "-m", "late");
    const late = sh(repo, "rev-parse", "HEAD");
    const noPush = async () => ({ ok: true as const });
    const out = await publishDeliveryBranch(repo, "topics/card-g", "github", undefined, noPush, ok, late);
    expect(out.refusal).toContain("is not on origin");
  });
});

describe("publishDeliveryBranch after the land rebased the card's branch", () => {
  let dir: string; let origin: string; let repo: string; let other: string;
  const noPr = async () => ({ ok: true as const, url: "" });
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "publish-rebase-"));
    origin = join(dir, "origin.git"); repo = join(dir, "repo"); other = join(dir, "other");
    sh(dir, "init", "--bare", "-b", "main", origin);
    sh(dir, "clone", origin, repo);
    writeFileSync(join(repo, "a"), "1");
    sh(repo, "add", "."); sh(repo, "commit", "-m", "base"); sh(repo, "push", "origin", "HEAD:main");
    sh(dir, "clone", origin, other);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** Publishes `name` on its old base, then main moves and the local branch is redone on top. */
  const rebased = (name: string) => {
    sh(repo, "checkout", "-b", name, "main");
    writeFileSync(join(repo, `${name.replace("/", "-")}.txt`), "x"); sh(repo, "add", "."); sh(repo, "commit", "-m", "card work");
    sh(repo, "push", "origin", name);
    sh(repo, "checkout", "main");
    writeFileSync(join(repo, `m-${name.replace("/", "-")}`), "m"); sh(repo, "add", "."); sh(repo, "commit", "-m", "main moves");
    sh(repo, "push", "origin", "main");
    sh(repo, "checkout", name); sh(repo, "rebase", "main");
  };

  test("the card's rebased branch replaces the old history on origin", async () => {
    rebased("topics/card-r1");
    expect(sh(origin, "rev-parse", "topics/card-r1")).not.toBe(sh(repo, "rev-parse", "topics/card-r1"));
    expect((await publishDeliveryBranch(repo, "topics/card-r1", "github", undefined, undefined, noPr)).refusal).toBeNull();
    expect(sh(origin, "rev-parse", "topics/card-r1")).toBe(sh(repo, "rev-parse", "topics/card-r1"));
  });

  test("a third party moving origin after the read is not overwritten", async () => {
    rebased("topics/card-r2");
    const theirs = (() => {
      sh(other, "fetch", "origin");
      sh(other, "checkout", "-B", "t", "origin/topics/card-r2");
      writeFileSync(join(other, "theirs"), "t"); sh(other, "add", "."); sh(other, "commit", "-m", "theirs");
      return sh(other, "rev-parse", "HEAD");
    })();
    let moved = false;
    const run: GitRunner = async (cwd, args) => {
      if (args[0] === "fetch" && args.includes("+refs/heads/topics/card-r2:refs/remotes/origin/topics/card-r2") && !moved) {
        moved = true;
        sh(other, "push", "origin", "t:topics/card-r2");
      }
      const r = Bun.spawnSync(["git", ...args], { cwd, env: gitEnv() });
      return { code: r.exitCode ?? 1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
    };
    const { refusal } = await publishDeliveryBranch(repo, "topics/card-r2", "github", run, undefined, noPr);
    expect(moved).toBe(true);
    expect(refusal).toContain("could not publish");
    expect(sh(origin, "rev-parse", "topics/card-r2")).toBe(theirs);
  });

  test("a branch that is not the card's (no topics/ name) is refused as before", async () => {
    rebased("feature/other");
    const before = sh(origin, "rev-parse", "feature/other");
    expect((await publishDeliveryBranch(repo, "feature/other", "github", undefined, undefined, noPr)).refusal).toContain("could not publish");
    expect(sh(origin, "rev-parse", "feature/other")).toBe(before);
  });

  test("origin holding a commit the card does not have is refused", async () => {
    rebased("topics/card-r3");
    sh(other, "fetch", "origin");
    sh(other, "checkout", "-B", "t3", "origin/topics/card-r3");
    writeFileSync(join(other, "foreign"), "f"); sh(other, "add", "."); sh(other, "commit", "-m", "foreign");
    sh(other, "push", "origin", "t3:topics/card-r3");
    const before = sh(origin, "rev-parse", "topics/card-r3");
    expect((await publishDeliveryBranch(repo, "topics/card-r3", "github", undefined, undefined, noPr)).refusal).toContain("could not publish");
    expect(sh(origin, "rev-parse", "topics/card-r3")).toBe(before);
  });
});

describe("publishDeliveryBranch remembers its successes by tip", () => {
  const BRANCH = "topics/card-cache";
  const TASK = "62532616-99af-4000-8000-000000000000";

  /** A fake checkout + GitHub: the branch is already on origin at `tip`, the draft is #41. */
  function world() {
    const state = { tip: "a".repeat(40), lsRemote: 0, prList: 0, draftFails: false };
    const run: GitRunner = async (_cwd, args) => {
      const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
      if (args[0] === "rev-parse" && args.includes(`refs/heads/${BRANCH}`)) return ok(`${state.tip}\n`);
      if (args[0] === "rev-parse") return ok("b".repeat(40));
      if (args[0] === "remote") return ok("git@github.com:o/r.git");
      if (args[0] === "rev-list") return ok("1\n");
      if (args[0] === "merge-base") return ok();
      if (args[0] === "ls-remote") { state.lsRemote++; return ok(`${state.tip}\trefs/heads/${BRANCH}\n`); }
      throw new Error(`unexpected git ${args.join(" ")}`);
    };
    const port = {
      repo: async () => ({ ok: true, value: "o/r" }),
      draftPullRequest: async () => {
        state.prList++; // `gh pr list --head` before opening
        return state.draftFails ? { ok: false, error: "gh: rate limited" } : { ok: true, value: { number: 41, url: "https://example.test/pull/41" } };
      },
      openPullRequests: async () => {
        state.prList++; // `gh pr list --state open --limit 200`
        return { ok: true, value: [{ number: 41, headRefName: BRANCH, title: `board: ${BRANCH} [card ${TASK.slice(0, 8)}]`, isDraft: true }] };
      },
      closePullRequest: async () => ({ ok: true, value: "closed" }),
      setPullRequestTitle: async () => ({ ok: true, value: "titled" }),
    } as unknown as GithubPort;
    const publish = () => publishDeliveryBranch(
      "/fake/repo", BRANCH, "github", run, undefined,
      (repoPath, branch, taskId) => openDraftPullRequest(repoPath, branch, taskId, port),
      state.tip, TASK,
    );
    return { state, publish };
  }
  /** The cleanup of earlier rounds is fire and forget: let it finish before counting. */
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await Bun.sleep(1); };

  test("the same tip twice: the second pass makes no ls-remote and no gh pr list", async () => {
    resetPublishCachesForTests();
    const { state, publish } = world();
    expect(await publish()).toEqual({ refusal: null, prUrl: "https://example.test/pull/41" });
    await settle();
    expect(state.lsRemote).toBeGreaterThan(0);
    expect(state.prList).toBeGreaterThan(0);
    state.lsRemote = 0; state.prList = 0;
    expect(await publish()).toEqual({ refusal: null, prUrl: "https://example.test/pull/41" });
    await settle();
    expect(state.lsRemote).toBe(0);
    expect(state.prList).toBe(0);
  });

  test("a new tip checks origin and the draft again, but the earlier rounds are cleaned once per draft", async () => {
    resetPublishCachesForTests();
    const { state, publish } = world();
    await publish(); await settle();
    const first = { lsRemote: state.lsRemote, prList: state.prList };
    state.lsRemote = 0; state.prList = 0;
    state.tip = "c".repeat(40);
    expect(await publish()).toEqual({ refusal: null, prUrl: "https://example.test/pull/41" });
    await settle();
    expect(state.lsRemote).toBe(first.lsRemote);
    // Only the draft lookup again: the 200-PR list of tagAndSupersede already ran for (card, #41).
    expect(state.prList).toBe(1);
    expect(first.prList).toBe(3);
  });

  test("a refusal is never remembered", async () => {
    resetPublishCachesForTests();
    const { state, publish } = world();
    state.draftFails = true;
    expect((await publish()).refusal).toContain("pull request could not be opened");
    const first = { lsRemote: state.lsRemote, prList: state.prList };
    state.lsRemote = 0; state.prList = 0;
    expect((await publish()).refusal).toContain("pull request could not be opened");
    expect(state.lsRemote).toBe(first.lsRemote);
    expect(state.prList).toBe(first.prList);
    expect(first.lsRemote).toBeGreaterThan(0);
    // The same tip, now accepted: the call goes through and only then is remembered.
    state.draftFails = false;
    expect((await publish()).refusal).toBeNull();
  });
});

describe("publishedByOrigin", () => {
  test("a node mirror is published by its origin, never by the node", () => {
    expect(publishedByOrigin({ claudeTaskId: "node-run:e2855f66" })).toBe(true);
  });
  test("a board card of this server is published here", () => {
    expect(publishedByOrigin({ claudeTaskId: undefined })).toBe(false);
    expect(publishedByOrigin({ claudeTaskId: "other:1" })).toBe(false);
  });
});
