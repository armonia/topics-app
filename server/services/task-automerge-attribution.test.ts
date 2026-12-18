/**
 * @covers LAND-13
 */
import { describe, test, expect } from "bun:test";
import { createTaskAutoMerge, landFallout } from "./task-automerge";
import { assistantAuthorEmails } from "./land-attribution-gate";
import { mkdtempSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const TIMEOUT = 120_000;

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe", env: gitEnv() });
  return new TextDecoder().decode(r.stdout).trim();
}

function commit(repo: string, file: string, msg: string, author?: string): void {
  writeFileSync(join(repo, file), `${file}\n`);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", ...(author ? ["--author", author] : []), "-m", msg);
}

/** A repo on main with one feature branch whose single commit is `msg` by `author`. */
function repoWithBranch(msg: string, author?: string): string {
  const repo = mkdtempSync(join(tmpdir(), "land-attribution-"));
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "owner@example.test");
  git(repo, "config", "user.name", "owner");
  commit(repo, "base.txt", "base");
  git(repo, "checkout", "-q", "-b", "topics/feature");
  commit(repo, "work.txt", msg, author);
  git(repo, "checkout", "-q", "main");
  return repo;
}

const land = (repo: string) =>
  createTaskAutoMerge({
    resolveTaskMerge: () => ({ repoPath: repo, branch: "topics/feature", defaultBranch: "main" }),
  });

describe("land attribution gate", () => {
  test("a branch with a Co-Authored-By assistant line is refused, and main is untouched", async () => {
    const repo = repoWithBranch("add work\n\nCo-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>");
    try {
      const before = git(repo, "rev-parse", "main");
      const res = await land(repo).tryMerge("t-1", "Feature");
      expect(res.status).toBe("skipped");
      if (res.status !== "skipped") return;
      expect(res.code).toBe("attribution");
      expect(res.reason).toContain("Co-Authored-By");
      expect(git(repo, "rev-parse", "main")).toBe(before);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, TIMEOUT);

  test("a branch authored by a foreign identity lands re-signed with the repo identity, same tree, no trailer", async () => {
    const repo = repoWithBranch("add work", "Claude <noreply@anthropic.com>");
    try {
      const tree = git(repo, "rev-parse", "topics/feature^{tree}");
      const res = await land(repo).tryMerge("t-2", "Feature");
      expect(res.status).toBe("merged");
      expect(git(repo, "rev-parse", "main^{tree}")).toBe(tree);
      const log = git(repo, "log", "--format=%an <%ae>%n%B", "main");
      expect(log).not.toContain("anthropic");
      expect(log.toLowerCase()).not.toContain("co-authored-by");
      expect(git(repo, "log", "-1", "--format=%ae", "topics/feature")).toBe("owner@example.test");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, TIMEOUT);

  test("a real person's commit is never re-signed: the land refuses it as a foreign author", async () => {
    const repo = repoWithBranch("add work", "Collega <collega@example.test>");
    try {
      const before = git(repo, "rev-parse", "main");
      const tip = git(repo, "rev-parse", "topics/feature");
      const res = await land(repo).tryMerge("t-5", "Feature");
      expect(res.status).toBe("skipped");
      if (res.status !== "skipped") return;
      expect(res.code).toBe("attribution");
      expect(git(repo, "rev-parse", "main")).toBe(before);
      expect(git(repo, "rev-parse", "topics/feature")).toBe(tip);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, TIMEOUT);

  test("the assistant author list defaults to one address and is configurable", () => {
    expect([...assistantAuthorEmails("")]).toEqual(["noreply@anthropic.com"]);
    expect([...assistantAuthorEmails(" A@x.test, b@x.test ")]).toEqual(["a@x.test", "b@x.test"]);
  });

  test("a clean branch lands", async () => {
    const repo = repoWithBranch("add work");
    try {
      const res = await land(repo).tryMerge("t-3", "Feature");
      expect(res.status).toBe("merged");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, TIMEOUT);

  // 13/12, card eb9f1340: the PC was offline, the land compared the branch with
  // a cached origin/main that predated a CI release bump the branch already had,
  // and refused the branch for that bot commit, asking the agent to rewrite it.
  test("an unrefreshable base does not judge the branch: trunk commits are never blamed on it", async () => {
    const repo = repoWithBranch("add work");
    const remote = mkdtempSync(join(tmpdir(), "land-attribution-remote-"));
    try {
      git(remote, "init", "-q", "--bare");
      git(repo, "remote", "add", "origin", remote);
      git(repo, "push", "-q", "origin", "main");
      git(repo, "fetch", "-q", "origin");
      // origin/main moves on with a bot commit; this checkout's cached copy does not see it.
      commit(repo, "VERSION", "chore(release): bump", "github-actions[bot] <bot@users.noreply.github.com>");
      git(repo, "push", "-q", "origin", "main");
      git(repo, "update-ref", "refs/remotes/origin/main", "main~1");
      git(repo, "reset", "-q", "--hard", "main~1");
      // The card branch was born from the fresh trunk, so it carries the bot commit.
      git(repo, "checkout", "-q", "topics/feature");
      git(repo, "rebase", "-q", git(remote, "rev-parse", "main"));
      git(repo, "checkout", "-q", "main");
      // The network goes down.
      git(repo, "remote", "set-url", "origin", join(remote, "gone"));
      const before = git(repo, "rev-parse", "main");
      const res = await land(repo).tryMerge("t-4", "Feature");
      expect(res.status).toBe("skipped");
      if (res.status !== "skipped") return;
      expect(res.code).toBe("base-unrefreshed");
      expect(git(repo, "rev-parse", "main")).toBe(before);
      const fall = landFallout(res.code);
      expect(fall.status).toBe("review");
      expect(fall.resume).toBeUndefined();
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(remote, { recursive: true, force: true });
    }
  }, TIMEOUT);

  // The pre-review realign follows the same rule: merging a cached trunk would
  // measure a tree that will never land, so it stops before touching the branch.
  test("the pre-review realign does not merge an unrefreshable base into the branch", async () => {
    const repo = repoWithBranch("add work");
    const remote = mkdtempSync(join(tmpdir(), "land-attribution-remote-"));
    try {
      git(remote, "init", "-q", "--bare");
      git(repo, "remote", "add", "origin", remote);
      git(repo, "push", "-q", "origin", "main");
      // The cached origin/main is ahead of the branch, so a realign would merge it.
      commit(repo, "trunk.txt", "trunk work");
      git(repo, "push", "-q", "origin", "main");
      git(repo, "fetch", "-q", "origin");
      git(repo, "remote", "set-url", "origin", join(remote, "gone"));
      const before = git(repo, "rev-parse", "topics/feature");
      const out = await land(repo).realign("t-5");
      expect(out.ok).toBe(false);
      if (out.ok) return;
      expect(out.unmeasured).toBe(true);
      expect(out.reason).toContain("base non aggiornata");
      expect(git(repo, "rev-parse", "topics/feature")).toBe(before);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(remote, { recursive: true, force: true });
    }
  }, TIMEOUT);

  test("the refusal sends the card back to the agent, never closes it", () => {
    expect(landFallout("attribution").status).toBe("in_progress");
  });
});
