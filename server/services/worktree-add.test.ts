/**
 * The birth of a worktree (`turn-host --worktree-add`), against real git.
 *
 * @covers WORKTREE-21
 *
 * Every case holds on any disk. Whether the files are cloned depends on the disk
 * of the temp folder: the report says which road was taken, and the count is
 * checked on APFS, btrfs and XFS (run with TMPDIR there), 0 elsewhere.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync, symlinkSync, copyFileSync, constants } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { turnHostBinary } from "../providers/native/turn-host-binary";
import { worktreeBirthBinary } from "./worktree-add";

const BIN = turnHostBinary();
const HOOK = join(import.meta.dir, "../../scripts/claude-hooks/worktree-hook.sh");

let base: string;
let repo: string;
let clones = false;
let seq = 0;

function run(cwd: string, cmd: string[], env: Record<string, string> = {}): { code: number; out: string; err: string } {
  const res = Bun.spawnSync(cmd, { cwd, env: { ...process.env, ...env }, stdin: "ignore" });
  return { code: res.exitCode, out: res.stdout.toString(), err: res.stderr.toString() };
}

function git(cwd: string, ...args: string[]): string {
  const res = run(cwd, ["git", ...args]);
  if (res.code !== 0) throw new Error(`git ${args.join(" ")}: ${res.err}`);
  return res.out;
}

function write(root: string, path: string, content: string) {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), content);
}

/** A repository whose main checkout is as dirty as a checkout gets. */
function makeRepo(name: string): string {
  const root = join(base, name);
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "t");
  git(root, "config", "user.email", "t@t");
  git(root, "config", "core.autocrlf", "false");
  // A smudge filter: what lands on disk is not what the blob holds.
  git(root, "config", "filter.upper.smudge", "tr a-z A-Z");
  git(root, "config", "filter.upper.clean", "tr A-Z a-z");
  write(root, ".gitattributes", "*.crlf text eol=crlf\n*.up filter=upper\n");
  write(root, ".gitignore", "secret.env\n");
  write(root, "plain.txt", "committed\n");
  write(root, "staged.txt", "committed\n");
  write(root, "gone.txt", "committed\n");
  write(root, "deep/er/file.txt", "deep\n");
  write(root, "other/file.txt", "other\n");
  write(root, "with space/é.txt", "name\n");
  write(root, "win.crlf", "one\ntwo\n");
  write(root, "shout.up", "quiet\n");
  write(root, "run.sh", "#!/bin/sh\n");
  chmodSync(join(root, "run.sh"), 0o755);
  symlinkSync("plain.txt", join(root, "link"));
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");

  write(root, "plain.txt", "uncommitted\n");
  write(root, "staged.txt", "staged only\n");
  git(root, "add", "staged.txt");
  rmSync(join(root, "gone.txt"));
  write(root, "untracked.txt", "mine\n");
  write(root, "secret.env", "TOKEN=1\n");
  return root;
}

function birth(root: string, args: (path: string) => string[], env: Record<string, string> = {}) {
  const path = join(base, `w${++seq}`);
  const res = run(root, [BIN, "--worktree-add", "--repo", root, "--path", path, "--", ...args(path)], env);
  const report = res.code === 0 ? (JSON.parse(res.out.trim().split("\n").pop()!) as { mode: string; cloned: number; files: number }) : null;
  return { ...res, path, report };
}

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "worktree-add-"));
  writeFileSync(join(base, "probe"), "x".repeat(8192));
  try {
    copyFileSync(join(base, "probe"), join(base, "probe2"), constants.COPYFILE_FICLONE_FORCE);
    clones = true;
  } catch {
    clones = false;
  }
  repo = makeRepo("main");
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("turn-host --worktree-add", () => {
  test("the binary under test is built and knows the command", async () => {
    expect(await worktreeBirthBinary(BIN)).toBe(BIN);
  });

  test("the copy is the starting commit: nothing uncommitted, untracked or ignored", () => {
    const born = birth(repo, (path) => ["-b", "card", path, "main"]);
    expect(born.code).toBe(0);
    expect(git(born.path, "status", "--porcelain")).toBe("");
    const at = (file: string) => readFileSync(join(born.path, file), "utf8");
    expect(at("plain.txt")).toBe("committed\n");
    expect(at("staged.txt")).toBe("committed\n");
    expect(at("gone.txt")).toBe("committed\n");
    expect(at("with space/é.txt")).toBe("name\n");
    expect(at("win.crlf")).toBe("one\r\ntwo\r\n");
    expect(at("shout.up")).toBe("QUIET\n");
    expect(readlinkSync(join(born.path, "link"))).toBe("plain.txt");
    expect(statSync(join(born.path, "run.sh")).mode & 0o111).not.toBe(0);
    expect(existsSync(join(born.path, "untracked.txt"))).toBe(false);
    expect(existsSync(join(born.path, "secret.env"))).toBe(false);
    expect(git(born.path, "symbolic-ref", "--short", "HEAD").trim()).toBe("card");
    // Six are cloned: the two dot files, run.sh and one file in each of the three
    // folders. Not the dirty three, not the two git converts, not the symlink.
    expect(born.report).toEqual(clones ? { mode: "clone", cloned: 6, files: 11 } : { mode: "git", cloned: 0, files: 0 });
    // The main checkout is as dirty as before.
    expect(readFileSync(join(repo, "plain.txt"), "utf8")).toBe("uncommitted\n");
  });

  test("writing in the copy leaves the main checkout alone", () => {
    const born = birth(repo, (path) => ["--detach", path, "main"]);
    writeFileSync(join(born.path, "deep/er/file.txt"), "changed\n");
    expect(readFileSync(join(repo, "deep/er/file.txt"), "utf8")).toBe("deep\n");
  });

  test("a clone is not older than the worktree it is born in", () => {
    const before = Date.now();
    const born = birth(repo, (path) => ["--detach", path, "main"]);
    expect(lstatSync(join(born.path, "deep/er/file.txt")).mtimeMs).toBeGreaterThan(before - 2000);
  });

  test("a sparse checkout stays sparse", () => {
    const root = makeRepo("sparse");
    git(root, "stash", "-q", "-u");
    git(root, "sparse-checkout", "set", "deep");
    const born = birth(root, (path) => ["-b", "narrow", path, "main"]);
    expect(born.code).toBe(0);
    expect(existsSync(join(born.path, "deep/er/file.txt"))).toBe(true);
    expect(existsSync(join(born.path, "other/file.txt"))).toBe(false);
    expect(git(born.path, "status", "--porcelain")).toBe("");
  });

  test("the post-checkout hook runs once, as with git", () => {
    const root = makeRepo("hooked");
    const log = join(base, "hook.log");
    write(root, ".git/hooks/post-checkout", `#!/bin/sh\necho "$1 $3" >> "${log}"\n`);
    chmodSync(join(root, ".git/hooks/post-checkout"), 0o755);
    // The test preload points core.hooksPath nowhere through GIT_CONFIG_*: one more pair wins.
    const n = Number(process.env.GIT_CONFIG_COUNT ?? "0");
    const hooks = { GIT_CONFIG_COUNT: String(n + 1), [`GIT_CONFIG_KEY_${n}`]: "core.hooksPath", [`GIT_CONFIG_VALUE_${n}`]: join(root, ".git/hooks") };
    expect(birth(root, (path) => ["-b", "h", path, "main"], hooks).code).toBe(0);
    expect(readFileSync(log, "utf8")).toBe(`${"0".repeat(40)} 1\n`);
  });

  test("a git-crypt key is in the worktree before the checkout", () => {
    const root = makeRepo("crypt");
    write(root, ".git/git-crypt/keys/default", "key");
    const born = birth(root, (path) => ["-b", "k", path, "main"]);
    expect(born.code).toBe(0);
    const gitDir = git(born.path, "rev-parse", "--absolute-git-dir").trim();
    expect(readFileSync(join(gitDir, "git-crypt/keys/default"), "utf8")).toBe("key");
    expect(git(born.path, "status", "--porcelain")).toBe("");
  });

  test("git's refusal comes through, and nothing is left", () => {
    const born = birth(repo, (path) => ["-b", "main", path, "main"]);
    expect(born.code).not.toBe(0);
    expect(born.err).toContain("main");
    expect(existsSync(born.path)).toBe(false);
  });

  test("the Claude Code hook makes its checkout with it", () => {
    const root = makeRepo("from-hook");
    const home = join(base, "home");
    const res = run(root, ["sh", HOOK, "add", root, "byhook"], {
      TOPICS_HOME: home,
      TOPICS_WORKTREES_DIR: join(base, "hook-root"),
      TOPICS_APP_URL: "http://127.0.0.1:1",
      TOPICS_TURN_HOST_BIN: BIN,
    });
    expect(res.code).toBe(0);
    const path = res.out.trim().split("\n").pop()!;
    expect(res.err).toContain(clones ? '"mode":"clone"' : '"mode":"git"');
    expect(git(path, "status", "--porcelain")).toBe("");
    expect(readFileSync(join(path, "plain.txt"), "utf8")).toBe("committed\n");
  });
});
