/**
 * The throwaway checkouts (a native chat's and a node check's) are born as the
 * manager's worktrees are.
 *
 * @covers WORKTREE-21
 *
 * The first case holds on any disk. The second asks the disk what each copy owns,
 * so it runs only where that can be asked: APFS (the macOS leg of the
 * `process-groups` job of ci.yml) and btrfs (run with TMPDIR there).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { ensureIsolatedWorkspace } from "../providers/native/production-isolation";
import type { DiscardGit } from "../lib/worktree-discard";
import { openNodeCheckWorktree } from "./node-check-worktree";
import { ownedMeter } from "../../tests/helpers/owned-bytes";

const TREE = join(import.meta.dir, "../..");
/** What a new copy of topics-app may own on a disk that clones, before its packages. */
const OWNED_LIMIT = 20 * 1024 * 1024;

const base = realpathSync(mkdtempSync(join(tmpdir(), "throwaway-")));
const owned = ownedMeter(base);

function git(cwd: string, ...args: string[]): string {
  const res = Bun.spawnSync(["git", "-C", cwd, ...args], { env: gitEnv({}) });
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr.toString()}`);
  return res.stdout.toString().trim();
}

const codeGit: DiscardGit = async (cwd, args) => ({ code: Bun.spawnSync(["git", "-C", cwd, ...args], { env: gitEnv({}) }).exitCode });

/** One copy of each kind of `repo`, made by the functions the server calls. */
async function births(repo: string, name: string): Promise<{ chat: string; check: string }> {
  const root = join(base, `${name}-worktrees`);
  const chat = (await ensureIsolatedWorkspace(repo, `topic:${name}`, repo, { root }))!;
  const lease = await openNodeCheckWorktree({
    git: codeGit, repoPath: repo, commit: git(repo, "rev-parse", "HEAD"), taskId: name, root: join(root, "checks"),
    resolveHead: async (cwd) => git(cwd, "rev-parse", "HEAD"),
    install: async () => {},
  });
  return { chat, check: lease!.cwd };
}

/** A copy is exactly its commit: clean, and nothing the main checkout has on top of it. */
function expectTheCommit(copy: string, repo: string): void {
  expect(git(copy, "status", "--porcelain")).toBe("");
  expect(git(copy, "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", "HEAD"));
  // The bytes on disk against the commit, not against the index's cached stats.
  git(copy, "-c", "core.checkStat=minimal", "update-index", "--really-refresh");
  expect(git(copy, "diff", "HEAD", "--name-only")).toBe("");
  expect(existsSync(join(copy, "untracked.txt"))).toBe(false);
}

/** A main checkout with work of its own that no copy may carry. */
function dirty(repo: string): void {
  writeFileSync(join(repo, "README.md"), "uncommitted\n");
  writeFileSync(join(repo, "untracked.txt"), "mine\n");
}

beforeAll(() => {
  const small = join(base, "small");
  git(base, "init", "-q", "-b", "main", small);
  git(small, "config", "user.name", "t");
  git(small, "config", "user.email", "t@t");
  writeFileSync(join(small, "README.md"), "committed\n");
  git(small, "add", "-A");
  git(small, "commit", "-qm", "base");
  dirty(small);
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("throwaway checkouts", () => {
  test("a chat copy and a node check copy are their commit, on any disk", async () => {
    const repo = join(base, "small");
    const { chat, check } = await births(repo, "small");
    expectTheCommit(chat, repo);
    expectTheCommit(check, repo);
  }, 60_000);

  test.skipIf(!owned)("each copy of this repository owns less than 20 MB of disk", async () => {
    const repo = join(base, "topics");
    git(base, "clone", "--quiet", "--config", "core.autocrlf=false", TREE, repo);
    git(repo, "checkout", "-q", "-B", "main");
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    dirty(repo);

    const copies = await births(repo, "topics");
    // Blocks not yet allocated would read as 0.
    Bun.spawnSync(["sync"]);
    const sizes = Object.entries(copies).map(([kind, copy]) => {
      const bytes = owned!([copy, git(copy, "rev-parse", "--absolute-git-dir")]);
      console.log(`[worktree-add] ${kind}: ${(bytes / 1048576).toFixed(2)} MiB owned`);
      return bytes;
    });
    for (const bytes of sizes) expect(bytes).toBeLessThan(OWNED_LIMIT);
    for (const copy of Object.values(copies)) expectTheCommit(copy, repo);
  }, 240_000);
});
