/**
 * «Which commits are this card's?» on a real git repo: a train or group branch
 * that merged the card is not their author, and an approved card with a green
 * pull request is never sent back to its agent for that question.
 *
 * @covers LAND-02
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTaskAutoMerge, landFallout, type AutoMergeDeps } from "./task-automerge";
import type { GithubPort } from "./ci-evidence";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const sh = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: ENV });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
};
const runGit = async (cwd: string, args: string[], opts?: { env?: Record<string, string>; stdin?: string }) => {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: { ...ENV, ...opts?.env }, ...(opts?.stdin !== undefined ? { stdin: Buffer.from(opts.stdin) } : {}) });
  return { code: r.exitCode ?? 1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
};
const commit = (cwd: string, file: string) => {
  writeFileSync(join(cwd, file), `${file}\n`);
  sh(cwd, "add", "-A");
  sh(cwd, "commit", "-q", "-m", `add ${file}`);
};

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

/** `main` checked out, and `topics/card` with two commits of its own. */
function cardRepo(): string {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "automerge-integrator-")));
  roots.push(repo);
  sh(repo, "init", "-q", "-b", "main");
  sh(repo, "config", "user.name", "t");
  sh(repo, "config", "user.email", "t@t");
  commit(repo, "base.txt");
  sh(repo, "switch", "-q", "-c", "topics/card");
  commit(repo, "one.txt");
  commit(repo, "two.txt");
  sh(repo, "switch", "-q", "main");
  return repo;
}

/** A branch off `main` that merges the card and another one, the shape of `train/26-12`. */
function trainBranch(repo: string): void {
  sh(repo, "switch", "-q", "-c", "train/x", "main");
  sh(repo, "merge", "-q", "--no-ff", "-m", "Merge card", "topics/card");
  commit(repo, "train.txt");
  sh(repo, "switch", "-q", "main");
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

const land = (repo: string, over: Partial<AutoMergeDeps> = {}) =>
  createTaskAutoMerge({
    resolveTaskMerge: () => ({ repoPath: repo, branch: "topics/card", defaultBranch: "main" }) as never,
    runGit,
    cardPullRequest: async () => ({ ok: true, value: null }),
    githubPort: () => ({ repo: async () => ({ ok: false, error: "no GitHub" }) }) as unknown as GithubPort,
    staticGates: async () => null,
    ...over,
  }).tryMerge("t1", "a card");

describe("land of a card a train branch already merged", () => {
  test("its commits stay its own and it lands", async () => {
    const repo = cardRepo();
    trainBranch(repo);
    const res = await land(repo);
    expect(res.status).toBe("merged");
    expect(sh(repo, "log", "--format=%s", "main")).toContain("add two.txt");
    expect(sh(repo, "log", "--format=%s", "main")).not.toContain("add train.txt");
  });

  test("with a pull request and a merge queue it goes in the queue", async () => {
    const repo = cardRepo();
    trainBranch(repo);
    const tip = sh(repo, "rev-parse", "topics/card");
    const pr = greenPr(tip, "queued");
    const res = await land(repo, pr);
    expect(res.status === "skipped" && res.code).toBe("pull-request-waiting-ci");
    expect(pr.asked).toEqual([tip]);
  });
});

describe("open, green, approved pull request: never back to the agent over whose commits these are", () => {
  /** Another branch born from the card: by ancestry the card has no commit of its own left. */
  const bornFromTip = (repo: string) => sh(repo, "branch", "topics/child", "topics/card");
  /** Born from the card's first commit: the card is mixed, and that commit is not on main. */
  const bornHalfway = (repo: string) => sh(repo, "branch", "topics/child", "topics/card~1");

  for (const [name, shape, code] of [["no commit left", bornFromTip, "unisolable"], ["part of them left", bornHalfway, "foreign-commits"]] as const) {
    test(`${name}: without a pull request it is refused, with one it goes to the merge queue`, async () => {
      const repo = cardRepo();
      shape(repo);
      const refused = await land(repo);
      expect(refused.status === "skipped" && refused.code).toBe(code);

      const tip = sh(repo, "rev-parse", "topics/card");
      const before = sh(repo, "rev-parse", "main");
      const pr = greenPr(tip, "queued");
      const res = await land(repo, pr);
      expect(res.status === "skipped" && res.code).toBe("pull-request-waiting-ci");
      expect(pr.asked).toEqual([tip]);
      expect(sh(repo, "rev-parse", "main")).toBe(before);
    });

    test(`${name}: a pull request GitHub does not take is not merged locally, and the card stays in review`, async () => {
      const repo = cardRepo();
      shape(repo);
      const before = sh(repo, "rev-parse", "main");
      const res = await land(repo, greenPr(sh(repo, "rev-parse", "topics/card"), "no-pr"));
      expect(res.status === "skipped" && res.code).toBe("pull-request-land-failed");
      expect(landFallout(res.status === "skipped" ? res.code : undefined).status).toBe("review");
      expect(sh(repo, "rev-parse", "main")).toBe(before);
    });
  }

  test("main moved, so the land realigns the branch: the pull request's head is what lands", async () => {
    const repo = cardRepo();
    bornFromTip(repo);
    const tip = sh(repo, "rev-parse", "topics/card");
    commit(repo, "later.txt");
    const pr = greenPr(tip, "queued");
    const res = await land(repo, pr);
    expect(res.status === "skipped" && res.code).toBe("pull-request-waiting-ci");
    expect(pr.asked).toEqual([tip]);
  });
});
