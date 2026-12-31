/**
 * @covers RUSTSRV-05
 * Bun and Rust on the same inputs, for `src/git/`: status, diffs, commit messages,
 * checkpoints, restore, the guard of the live checkout. Repositories are made here,
 * two identical ones where a call writes.
 *
 *   cargo build --release --manifest-path native/server-worktrees/Cargo.toml
 *   bun test native/server-worktrees/parity.git.test.ts
 */
import { afterAll, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitPathAffectsStatus, refPathAffectsStatus, refreshGitStatus, unwatchGitDir, watchGitDir } from "../../server/git-watcher";
import {
  budgetedDiff, buildSystemPrompt, buildUserPrompt, isProviderError, rulesFallback, splitDiffByFile, stagedEntries, usableMessage,
} from "../../server/lib/commit-message";
import { gitDiffBundle, gitDiffStat } from "../../server/lib/git-diff-stat";
import { repoIdentity } from "../../scripts/lib/git/git-identity";
import { parsePorcelainZ } from "../../server/lib/git-porcelain";
import {
  claimGitStatusBroadcast, gitStatusGeneration, invalidateGitCache, readGitStatusCache, setGitStatusFileWatcher, writeGitStatusCache,
} from "../../server/lib/git-status-cache";
import { evaluateBranchChange, liveCheckoutGuardCommand, liveCheckoutGuardSettings } from "../../server/lib/live-checkout-branch-guard";
import { applyRestorePlan, buildRestorePlan } from "../../server/services/checkpoint-restore-plan";
import {
  captureTurnCheckpoint, dropTurnCheckpoints, isGitRepo, listRestorePoints, listTurnCheckpoints, pruneTurnCheckpoints, runGit, sessionRefSlug,
} from "../../server/services/turn-checkpoints";
import { startDriver } from "./driver";
import { gitEnv } from "../../tests/setup/bun-test-preload";

// Every case is dozens of real git processes.
setDefaultTimeout(120_000);

const driver = startDriver();
const roots: string[] = [];
afterAll(() => {
  driver.stop();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const PAST = { GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z" };

function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...PAST } }).trim();
}

function put(dir: string, file: string, content: string | Uint8Array) {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), content);
}

function repo(change: (dir: string) => void = () => {}): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-git-")));
  roots.push(root);
  const dir = join(root, "repo");
  mkdirSync(dir);
  sh(dir, "init", "-q", "-b", "main");
  for (const [key, value] of [["user.name", "t"], ["user.email", "t@localhost"], ["core.autocrlf", "false"], ["core.hooksPath", "none"]])
    sh(dir, "config", key, value);
  put(dir, "f.txt", "one\ntwo\n");
  put(dir, "sub/g.txt", "one\n");
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", "first");
  change(dir);
  return dir;
}

/** What differs between two twin repositories: ids, dates, folders. */
const same = (value: unknown) =>
  JSON.parse(
    (JSON.stringify(value) ?? "null")
      .replace(/\b[0-9a-f]{40}\b/g, "SHA")
      .replace(/parity-git-\w+/g, "ROOT")
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})/g, "DATE"),
  );
const caught = (promise: Promise<unknown>) => promise.catch((error: Error) => ({ threw: error.message }));

describe("commit message", () => {
  const file = (name: string, lines: number, text = "+line of text") =>
    [`diff --git a/${name} b/${name}`, "index 1..2 100644", `@@ -0,0 +1,${lines} @@`, ...Array(lines).fill(text)].join("\n");
  const diffs = [
    "", " \n ", "no header", file("a.ts", 3), "noise\n" + file("a.ts", 1), "diff --git a/old b/new\nsimilarity index 100%\n",
    "diff --git a/x b/", "diff --git a/x b/y b/z\n+1", [file("big.ts", 900), file("small.ts", 2), file("é 😀.ts", 700, "+è 😀 ok")].join("\n"),
    `${file("one.ts", 0)}\n+${"x".repeat(20_000)}`, `${Array.from({ length: 60 }, (_, i) => file(`f${i}.ts`, i)).join("\n")}\n`,
  ];
  test("the diff, whole and within a budget", async () => {
    for (const diff of diffs) {
      expect(await driver.call("splitDiffByFile", { diff })).toEqual(splitDiffByFile(diff));
      for (const budget of [0, 50, 500, 12_000]) expect(await driver.call("budgetedDiff", { diff, budget })).toBe(budgetedDiff(diff, budget).toWellFormed());
      expect(await driver.call("buildUserPrompt", { stat: " a | 1 +\n", diff })).toBe(buildUserPrompt(" a | 1 +\n", diff));
    }
    expect(await driver.call("buildUserPrompt", { stat: "", diff: "" })).toBe(buildUserPrompt("", ""));
  });
  test("prompt, fallback, answer", async () => {
    for (const examples of [[], [""], ["one", "", "due"]])
      expect(await driver.call("buildSystemPrompt", { examples })).toBe(buildSystemPrompt(examples));
    for (const text of ["", " M a.txt\0", "M  a\0", "A  a\0A  b\0", "D  a\0", "R  new\0old\0", "A  a\0M  b\0MM c\0?? d\0!! e\0", "A  a\0A  b\0A  c\0A  d\0"]) {
      expect(await driver.call("stagedEntries", { text })).toEqual(stagedEntries(text));
      expect(await driver.call("rulesFallback", { text })).toBe(rulesFallback(parsePorcelainZ(text)));
    }
    for (const content of ["", "  ", "Error: CLI exited", " error: x", "Errore: x", "ok", "```\nmsg\n```", "```text\nmsg\n\nbody\n```\n", "```\n```", "```a b\nx\n```", "```\n \n```", "é"]) {
      expect(await driver.call("isProviderError", { content })).toBe(isProviderError(content));
      expect(await driver.call("usableMessage", { content })).toBe(usableMessage(content));
    }
  });
});

test("the identity of a checkout", async () => {
  const cases = [repo(), repo((dir) => sh(dir, "config", "user.name", "")), join(tmpdir(), "parity-git-missing")];
  for (const path of cases) expect(await driver.call("repoIdentity", { path })).toEqual(await repoIdentity(path));
});

describe("diff stat and bundle", () => {
  const dir = repo((d) => {
    put(d, "old name.txt", "a\nb\nc\nd\ne\nf\n");
    put(d, "gone.txt", "x\n");
    put(d, "città.txt", "x\n");
    put(d, "data.bin", new Uint8Array([1, 0, 2]));
    put(d, ".gitattributes", "*.lock -diff\n*.txt2 diff\n");
    put(d, ".gitignore", "ignored/\n");
    sh(d, "add", "-A");
    sh(d, "commit", "-qm", "second");
    sh(d, "mv", "old name.txt", "sub/new name.txt");
    rmSync(join(d, "gone.txt"));
    put(d, "città.txt", "x\ny");
    put(d, "data.bin", new Uint8Array([1, 0, 3]));
    put(d, "f[1].txt", "bracket\n");
    put(d, "ignored/x", "x");
    put(d, "new/plain.txt", "a\nb");
    put(d, "new/empty.txt", "");
    put(d, "new/nul.bin", new Uint8Array([65, 10, 0]));
    put(d, "new/late nul.bin", Buffer.concat([Buffer.alloc(9000, 10), Buffer.from([0])]));
    put(d, "new/dep.lock", "a\n");
    put(d, "new/forced.txt2", new Uint8Array([65, 0, 10]));
  });
  const ranges = ["HEAD", "HEAD~1", "HEAD~1..HEAD", "nowhere"];
  const options = [{}, { includeUntracked: true }, { includeUntracked: true, paths: ["f[1].txt", "new/plain.txt", "città.txt"] }, { paths: [] }, { paths: ["missing"] }];
  test("on every range and scope", async () => {
    for (const path of [dir, join(dir, "sub"), join(dir, "missing")])
      for (const range of ranges)
        for (const o of options) {
          expect(await driver.call("gitDiffStat", { path, range, ...o })).toEqual(await gitDiffStat(path, range, o));
          expect(await driver.call("gitDiffBundle", { path, range, ...o })).toEqual(await gitDiffBundle(path, range, o));
        }
    const capped = { includeUntracked: true, untrackedCap: 2 };
    expect(await driver.call("gitDiffStat", { path: dir, range: "HEAD", ...capped })).toEqual(await gitDiffStat(dir, "HEAD", capped));
  });
  test("a patch past the cap", async () => {
    const big = repo((d) => {
      for (const name of ["a", "b", "c"]) put(d, `${name}.txt`, "è 😀 riga lunga\n".repeat(8000));
    });
    const o = { includeUntracked: true };
    const got = await driver.call<{ truncated: boolean }>("gitDiffBundle", { path: big, range: "HEAD", ...o });
    expect(got.truncated).toBe(true);
    expect(got).toEqual(await gitDiffBundle(big, "HEAD", o));
  });
});

describe("the live status", () => {
  test("names that change the status", async () => {
    for (const name of [null, "HEAD", "index", "index.lock", "packed-refs", "FETCH_HEAD", "remotes/origin/HEAD", "remotes\\origin\\HEAD", "remotes/origin/HEAD.lock", "heads/main", ""]) {
      expect(await driver.call("gitPathAffectsStatus", { name })).toBe(gitPathAffectsStatus(name));
      expect(await driver.call("refPathAffectsStatus", { name })).toBe(refPathAffectsStatus(name));
    }
  });

  test("the event of a refresh, and its silence when nothing changed", async () => {
    const events: unknown[] = [];
    const ctx = { broadcastToAll: (event: unknown) => void events.push(event) } as never;
    const refresh = async (path: string) => {
      events.length = 0;
      await refreshGitStatus(path, ctx);
      return events.slice();
    };
    const dir = repo();
    const linked = join(dirname(dir), "linked");
    sh(dir, "worktree", "add", "-q", "-b", "card", linked);
    const empty = join(dirname(dir), "empty");
    mkdirSync(empty);
    sh(empty, "init", "-q", "-b", "main");
    const steps: Array<[string, () => void]> = [
      ["clean", () => {}],
      ["again", () => {}],
      ["modified", () => put(linked, "f.txt", "one\nthree\n")],
      ["staged", () => sh(linked, "add", "-A")],
      ["both sides", () => put(linked, "f.txt", "one\n")],
      ["untracked", () => put(linked, "new dir/x.txt", "x\n")],
      ["renamed", () => sh(linked, "mv", "sub/g.txt", "sub/h.txt")],
      ["committed", () => sh(linked, "commit", "-qm", "second")],
      ["detached", () => sh(linked, "checkout", "-q", "--detach")],
    ];
    // The driver's watcher never fires, so Bun's must not either: a live one refreshes
    // on its own between two steps and claims the broadcast this test compares.
    const silent = spyOn(fs, "watch").mockImplementation((() => ({ close() {} })) as never);
    for (const path of [linked, join(linked, "sub"), dir, empty, join(tmpdir(), "parity-git-missing")]) {
      await driver.call("gitWatch", { path, worktreeId: "w-1" });
      watchGitDir(path, ctx, "w-1");
    }
    expect(silent).toHaveBeenCalled();
    silent.mockRestore();
    for (const [name, change] of steps) {
      change();
      for (const path of [linked, join(linked, "sub"), dir, empty, dirname(dir)])
        expect({ name, path, events: await driver.call("gitRefresh", { path }) }).toEqual({ name, path, events: (await refresh(path)) as never });
    }
    for (const path of [linked, dir, empty]) {
      await driver.call("gitUnwatch", { path });
      unwatchGitDir(path);
      expect(await driver.call("gitRefresh", { path })).toEqual((await refresh(path)) as never);
    }
  });

  test("the cache, its age and what was broadcast", async () => {
    const path = "/parity/cache";
    const status = (branch: string, ago = "now") => ({ branch, lastCommit: { hash: "h", message: "m", author: "a", ago }, files: [], ahead: 0, behind: 0 });
    const both = async (op: string, args: Record<string, unknown>, bun: unknown) =>
      expect({ op, args, got: await driver.call("statusCache", { op, path, ...args }) }).toEqual({ op, args, got: (bun ?? null) as never });
    const read = (at: number) => both("read", { at }, readGitStatusCache(path, () => at));
    const write = (at: number, value: ReturnType<typeof status>) => both("write", { at, status: value }, writeGitStatusCache(path, value, () => at));
    const claim = (value: ReturnType<typeof status>, worktreeId?: string) =>
      both("claim", { status: value, worktreeId }, claimGitStatusBroadcast(path, value, worktreeId));
    await both("generation", {}, gitStatusGeneration(path));
    await read(0);
    await write(10, status("a"));
    for (const at of [10, 5009, 5010]) await read(at);
    await both("fileWatcher", { live: true }, setGitStatusFileWatcher(path, true));
    await read(5010);
    await claim(status("a"));
    await claim(status("a", "later"));
    await claim(status("a"), "w");
    await write(20, status("b"));
    await claim(status("a"), "w");
    await both("invalidate", {}, invalidateGitCache(path));
    await read(20);
    await both("invalidate", {}, invalidateGitCache(path));
    await both("generation", {}, gitStatusGeneration(path));
  });
});

describe("the live checkout", () => {
  const live = repo();
  const linked = join(dirname(live), "linked");
  sh(live, "worktree", "add", "-q", "-b", "card", linked);
  const top = sh(live, "rev-parse", "--show-toplevel");
  // The repositories do not change while asking: one spawn per question is enough.
  const answers = new Map<string, string | null>();
  const git = (dir: string, args: string[]) => {
    const key = JSON.stringify([dir, args]);
    if (!answers.has(key)) {
      const r = spawnSync("git", ["-C", dir, ...args], { env: gitEnv(), encoding: "utf-8" });
      answers.set(key, r.status === 0 ? r.stdout : null);
    }
    return answers.get(key)!;
  };
  const commands = [
    "git checkout -b x", "git switch -c x", "git switch card", "git checkout --detach", "git checkout -d", "git checkout --orphan x", "git checkout -bx", "git switch .",
    "git checkout", "git checkout .", "git checkout -- f", "git checkout card -- f", "git checkout -b x -- y", "git checkout -p card", "git checkout --theirs f", "git checkout -",
    `git -C ${top} checkout -b x`, `git -C '${top}' checkout x`, `cd ${top} && git checkout -B x`, `cd "${top}"; git stash`, `cd ${linked} && git stash`, "cd sub && git switch x",
    "cd && git switch x", "cd '' && git switch x", "echo hi; git checkout card", "true || git checkout card", "ls | git checkout card", "x=$(git checkout card)", "x=`git checkout card`", "(git checkout card)",
    "git -c a=b checkout card", "git -c", "git -C", "git --no-pager checkout card", "git", "  ", "", "gitk checkout x", "'git' checkout x", "git 'checkout' x", "git \"check out\" x", "git 'unclosed checkout x",
    "git read-tree HEAD", "git update-index --refresh", "git checkout-index -a", "git rm f", "git stash", "git stash list", "git stash show", "git stash pop",
    "git clean -fd", "git clean -nd", "git clean --dry-run", "git clean -e n", "git clean -f1n", "git reset", "git reset -q", "git reset HEAD", "git reset @", "git reset HEAD~1", "git reset --hard", "git reset --soft HEAD",
    "git reset -- f", "git reset abc -- f", "git reset --hard -- f", "git reset --mixed origin/main",
    "git checkout-index --prefix=/elsewhere/ -a", "git checkout-index --prefix /elsewhere/ -a", "git checkout-index --prefix", "git checkout-index --prefix= -a", "git checkout-index --prefix=$D/ -a",
    "git checkout-index --prefix=./sub/ -a", `git checkout-index --prefix=/tmp/..${top}/x/ -a`, `git checkout-index --prefix=${top}2/ -a`, `git checkout-index --prefix=${linked}/ -a`, "git checkout-index --prefix=../out/ -a",
    "GIT_INDEX_FILE=/i git read-tree HEAD", "GIT_INDEX_FILE= git read-tree HEAD", "export GIT_INDEX_FILE=$(mktemp) && git read-tree HEAD", "export A=1; git read-tree HEAD", "GIT_INDEX_FILE=/i git checkout-index -a",
    "cat <<'EOF' > n\ngit checkout main\nEOF", "cat <<EOF\ngit stash\nEOF\ngit stash", "cat <<-EOF\n\tgit stash\n\tEOF\ntrue", "cat <<\"E F\"\ngit stash\nE F", "cat <<\\EOF\ngit stash\nEOF", "cat <<EOF\r\ngit stash\nEOF\r\ngit stash",
    "cat <<<EOF\ngit stash", "git checkout card <<EOF\nx\nEOF", "cat <<EOF\ngit stash", "cd ~/repo && git stash", "cd $HOME/repo && git stash", "git -C ${HOME}/repo stash", "cd ~x && git stash", "git commit -m 'git checkout x'",
    "git commit -m \"a; git checkout card\"", "git fetch && git merge x", "git worktree add ../x", "git branch -D x",
    "/usr/bin/git checkout -b x", `git --git-dir=${top}/.git --work-tree=${top} checkout x`, `(cd ${top}; git checkout x)`, `pushd ${top} && git commit -m x; popd`,
    "git -C $L checkout x", "git -C $L status", "bash -c 'git checkout x'", "sh -lc \"cd $X && git commit\"", "eval 'git stash'", "echo git commit | sh", "bash <<'EOF'\ngit commit\nEOF",
    "git update-ref -m why refs/heads/main HEAD", "git update-ref --stdin", "git update-ref refs/heads/card HEAD", "git symbolic-ref HEAD refs/heads/main", "git branch -M main", "git branch -C card main", "git branch -f main HEAD", "git branch -f other main",
    "git checkout --ignore-other-worktrees main", "git worktree add -f ../x main", "git worktree add -b again ../x main",
    "git commit -qm x", "git merge x", "git restore .", "git restore --staged .", "git update-ref refs/heads/main HEAD", "git symbolic-ref HEAD", "git co x", "git -c alias.s=commit s",
    "env A=1 timeout 5 git commit", "find . -exec git add {} ';'", "python3 -c 'import os; os.system(\"git commit\")'", "G=git; $G commit", "g''it commit", "if true; then git commit; fi",
    "cd \"$(mktemp -d)\" && git init && git commit -m x", "d=$(mktemp -d); git -C $d commit", "cd \"$(git rev-parse --show-toplevel)\" && git commit", "cd $(pwd) && git commit",
    "git commit -m \"$(cat <<'EOF'\nit's ) done\nEOF\n)\" 2>&1 | head", "cat <<EOF\n$(git commit)\nEOF", "cd /no/such; git commit", "cd - && git commit", "git clone . sub2", "git clone x /elsewhere/y", "x=${Y:-$(git commit)}",
  ];
  // Thousands of cases, each a git spawn: one driver per folder, side by side.
  const ask = (env: Record<string, string | undefined> = process.env) =>
    Promise.all([live, linked, join(live, "sub"), dirname(live), "/no/such/folder"].map(async (cwd) => {
      const d = startDriver(env);
      try {
        for (const onlyRoot of ["", top, `${top}/`, "/other"])
        for (const liveRoot of onlyRoot ? [""] : ["", top, "/other"])
        for (const command of commands) {
          const input = { command, cwd, onlyRoot, liveRoot };
          expect({ ...input, got: await d.call("evaluateBranchChange", input) }).toEqual({ ...input, got: evaluateBranchChange(input, git) });
        }
      } finally {
        d.stop();
      }
    }));
  test("every command, in every place", async () => {
    await ask();
  }, 600_000);

  test("with the home folder above the checkout", async () => {
    const before = process.env.HOME;
    process.env.HOME = dirname(live);
    const home = startDriver({ ...process.env, HOME: dirname(live) });
    try {
      expect(await home.call("evaluateBranchChange", { command: "cd ~/repo && git stash", cwd: "/", onlyRoot: "" })).toContain("live checkout");
      await ask({ ...process.env, HOME: dirname(live) });
    } finally {
      home.stop();
      if (before === undefined) delete process.env.HOME;
      else process.env.HOME = before;
    }
  }, 600_000);

  test("the hook reads its request, and its settings carry any command", async () => {
    const request = JSON.stringify({ tool_input: { command: "git stash" }, cwd: live });
    expect(await driver.call("liveCheckoutGuardHook", { request, cwd: "/" })).toBe(evaluateBranchChange({ command: "git stash", cwd: live }, git));
    expect(await driver.call("liveCheckoutGuardHook", { request: "{}", cwd: live })).toBeNull();
    expect(await driver.call("liveCheckoutGuardHook", { request: "no", cwd: live })).toHaveProperty("threw");
    const command = liveCheckoutGuardCommand("/h/x.mjs");
    expect(await driver.call("liveCheckoutGuardSettings", { command })).toEqual(liveCheckoutGuardSettings("/h/x.mjs"));
  });
});

describe("checkpoints and restore", () => {
  /** One step on both twins; answers and refs must agree, dates and ids aside. */
  const twins = (change?: (dir: string) => void) => {
    const [bun, rust] = [repo(change), repo(change)];
    const both = async (fn: string, args: Record<string, unknown>, run: (dir: string) => Promise<unknown>, at = "") => {
      const got = await driver.call<any>(fn, { path: join(rust, at), ...args });
      const want = (await caught(run(join(bun, at)))) as any;
      expect({ fn, args: same(args), got: same(got) }).toEqual({ fn, args: same(args), got: same(want) });
      return { got, want };
    };
    const edit = (act: (dir: string) => void) => [bun, rust].forEach(act);
    const refs = (dir: string) => sh(dir, "for-each-ref", "--format=%(refname) %(tree) %(parent) %(authorname) %(authoremail) %(contents:subject)", "refs/topics");
    return { bun, rust, both, edit, refs };
  };
  const S = "topic-42/session";

  test("session names", async () => {
    for (const session of ["", "a", S, "../ ..refs\\weird:name.lock", "...", "a..b...c", "x.LOCK", "x.lock.lock", ".lock", "é😀", "-.-a", "a.lock.", "ck"])
      expect(await driver.call("sessionRefSlug", { session })).toBe(sessionRefSlug(session));
  });

  test("git, its errors and folders that are no repository", async () => {
    const { rust, both } = twins((dir) => put(dir, "worktrees/gone/x.txt", "x\n"));
    for (const args of [["status", "--porcelain"], ["rev-parse", "nowhere"], ["no-such-command"], ["log", "-1", "--format=%s"]])
      await both("checkpointGit", { args }, (dir) => runGit(args, dir));
    const missing = join(dirname(rust), "missing");
    expect(await driver.call("checkpointGit", { path: missing, args: ["status"] })).toEqual(await runGit(["status"], missing));
    for (const at of ["", "sub", "worktrees/gone", "..", "missing", "../missing"]) {
      await both("isGitRepo", {}, (dir) => isGitRepo(dir), at);
      await both("captureTurnCheckpoint", { session: "a", label: "l" }, (dir) => captureTurnCheckpoint(dir, "a", "l"), at);
      await both("listTurnCheckpoints", { session: "a" }, (dir) => listTurnCheckpoints(dir, "a"), at);
    }
  });

  test("turns, marks, pruning, closing", async () => {
    const { bun, rust, both, edit, refs } = twins();
    const capture = (label: string, kind: "before" | "after" | "manual", keep = 50) =>
      both("captureTurnCheckpoint", { session: S, label, kind, keep }, (dir) => captureTurnCheckpoint(dir, S, label, kind, keep));
    const listed = async () => {
      await both("listTurnCheckpoints", { session: S }, (dir) => listTurnCheckpoints(dir, S));
      await both("listRestorePoints", { session: S }, (dir) => listRestorePoints(dir, S));
      expect(refs(rust)).toBe(refs(bun));
    };
    await listed();
    await capture("turn 1", "before");
    await capture("same bytes", "before");
    await capture("turn 1", "after");
    await capture("turn 1", "after");
    await capture("turn: è 😀\nsecond line", "before");
    await listed();
    edit((dir) => put(dir, "new/x.txt", "x\n"));
    await capture("by hand", "manual");
    edit((dir) => rmSync(join(dir, "f.txt")));
    await capture("turn 3", "after", 2);
    await listed();
    await both("pruneTurnCheckpoints", { session: S, keep: 1 }, (dir) => pruneTurnCheckpoints(dir, S, 1));
    await both("pruneTurnCheckpoints", { session: S, keep: 0 }, (dir) => pruneTurnCheckpoints(dir, S, 0));
    await listed();
    // A ref from before kinds existed, and one whose name is not a number.
    edit((dir) => {
      const id = sh(dir, "commit-tree", "HEAD^{tree}", "-m", "topics-checkpoint: old\n\nTopics-Session: x\n");
      sh(dir, "update-ref", "refs/topics/checkpoints/old/0000000003", id);
      sh(dir, "update-ref", "refs/topics/checkpoints/old/name", id);
    });
    await both("listTurnCheckpoints", { session: "old" }, (dir) => listTurnCheckpoints(dir, "old"));
    await both("dropTurnCheckpoints", { session: S }, (dir) => dropTurnCheckpoints(dir, S));
    await listed();
  });

  test("a branch with no commits", async () => {
    const { both } = twins((dir) => sh(dir, "checkout", "-q", "--orphan", "empty"));
    await both("captureTurnCheckpoint", { session: S, label: "l" }, (dir) => captureTurnCheckpoint(dir, S, "l"));
  });

  test("the plan and what it does to the files", async () => {
    const { bun, rust, both, edit } = twins((dir) => put(dir, "a[1].txt", "one\n"));
    const plan = async (target: { got: any; want: any }, turnActive = false) => {
      const args = { session: S, target: target.got.commit, turnActive };
      return both("buildRestorePlan", args, (dir) => buildRestorePlan(dir, S, target.want.commit, { turnActive }));
    };
    const apply = async (made: { got: any; want: any }) => {
      const got = await driver.call("applyRestorePlan", { path: rust, plan: made.got });
      expect(same(got)).toEqual(same(await caught(applyRestorePlan(bun, made.want))));
      expect(sh(rust, "status", "--porcelain", "-z")).toBe(sh(bun, "status", "--porcelain", "-z"));
      for (const file of ["f.txt", "sub/g.txt", "made.txt", "person.txt", "a[1].txt", "a1.txt", "late.txt"]) {
        const text = (dir: string) => (existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8") : null);
        expect({ file, text: text(rust) }).toEqual({ file, text: text(bun) });
      }
    };
    const capture = (kind: "before" | "after") =>
      both("captureTurnCheckpoint", { session: S, label: "t", kind }, (dir) => captureTurnCheckpoint(dir, S, "t", kind));
    await plan({ got: { commit: "nowhere" }, want: { commit: "nowhere" } });
    const start = await capture("before");
    await plan(start);
    edit((dir) => {
      put(dir, "f.txt", "turn\n");
      put(dir, "made.txt", "turn\n");
      put(dir, "late.txt", "turn\n");
      put(dir, "a[1].txt", "turn\n");
      sh(dir, "mv", "sub/g.txt", "sub/moved.txt");
    });
    await apply(await plan(start));
    await apply(await plan(start, true));
    await capture("after");
    edit((dir) => {
      put(dir, "person.txt", "person\n");
      put(dir, "a1.txt", "person\n");
      put(dir, "late.txt", "person\n");
    });
    await apply(await plan(start));
    // Another session came later.
    edit((dir) => {
      const id = execFileSync("git", ["commit-tree", "HEAD^{tree}", "-m", "x"], { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_COMMITTER_DATE: "4000000000 +0000", GIT_AUTHOR_DATE: "4000000000 +0000" } }).trim();
      sh(dir, "update-ref", "refs/topics/checkpoints/other/0000000000", id);
    });
    await apply(await plan(start));
    edit((dir) => sh(dir, "checkout", "-q", "--detach"));
    await plan(start);
    expect(same(await driver.call("buildRestorePlan", { path: dirname(rust), session: S, target: "x" }))).toEqual(same(await buildRestorePlan(dirname(bun), S, "x")));
  });

  /**
   * Two defects of the Bun server, reproduced by the Rust one on purpose. Each case
   * fixes the outcome in full, so that a cure on one side alone turns it red.
   */
  const undo = async (setup: (dir: string) => void, turn: (dir: string) => void, person: (dir: string) => void, at: string, files: string[]) => {
    const { bun, rust, both, edit } = twins(setup);
    const capture = (kind: "before" | "after") =>
      both("captureTurnCheckpoint", { session: S, label: "t", kind }, (dir) => captureTurnCheckpoint(dir, S, "t", kind), at);
    const start = await capture("before");
    edit(turn);
    await capture("after");
    edit(person);
    const target = start.got.commit;
    const plan = await both("buildRestorePlan", { session: S, target }, (dir) => buildRestorePlan(dir, S, start.want.commit), at);
    const want = await caught(applyRestorePlan(join(bun, at), plan.want));
    const got = await driver.call("applyRestorePlan", { path: join(rust, at), plan: plan.got });
    expect(same(got)).toEqual(same(want));
    const read = (dir: string) => Object.fromEntries(files.map((f) => [f, existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : null]));
    expect(read(rust)).toEqual(read(bun));
    return { plan: plan.want, outcome: want as any, files: read(bun) };
  };

  test("known defect: a first name that starts with a blank is not protected", async () => {
    // Modified by the turn, then by the person: the person's text is overwritten.
    const edited = await undo(
      (dir) => put(dir, " kept.txt", "one\n"),
      (dir) => [" kept.txt", " made.txt"].forEach((f) => put(dir, f, "turn\n")),
      (dir) => [" kept.txt", " made.txt"].forEach((f) => put(dir, f, "person\n")),
      "",
      [" kept.txt", " made.txt"],
    );
    // Only the first name of the list is trimmed: the second is skipped, as it should.
    expect(edited.plan.entries).toEqual([{ path: " kept.txt", state: "modified" }]);
    expect(edited.plan.skipped).toEqual([{ path: " made.txt", state: "added", reason: "changed-after-checkpoint" }]);
    expect(edited.files).toEqual({ " kept.txt": "one\n", " made.txt": "person\n" });
    // Created by the turn, then rewritten by the person: the file is deleted.
    const made = await undo(() => {}, (dir) => put(dir, " made.txt", "turn\n"), (dir) => put(dir, " made.txt", "person\n"), "", [" made.txt"]);
    expect(made.outcome).toMatchObject({ removed: 1, skipped: [] });
    expect(made.files).toEqual({ " made.txt": null });
  });

  test("known defect: in a subfolder of a repository the wrong paths are touched", async () => {
    const files = ["pkg/a.txt", "pkg/new.txt", "pkg/pkg/a.txt", "pkg/pkg/new.txt"];
    const start = (dir: string) => {
      put(dir, "pkg/a.txt", "one\n");
      put(dir, "pkg/pkg/a.txt", "one\n");
      put(dir, "pkg/pkg/new.txt", "person\n");
    };
    const turn = (dir: string) => {
      put(dir, "pkg/a.txt", "turn\n");
      put(dir, "pkg/new.txt", "turn\n");
    };
    const twin = await undo(start, turn, (dir) => put(dir, "pkg/pkg/a.txt", "person\n"), "pkg", files);
    expect(twin.plan.entries).toEqual([{ path: "pkg/a.txt", state: "modified" }, { path: "pkg/new.txt", state: "added" }]);
    expect(twin.outcome).toMatchObject({ restored: 1, removed: 1, skipped: [] });
    // The turn is still there; the person's edit and the person's file are gone.
    expect(twin.files).toEqual({ "pkg/a.txt": "turn\n", "pkg/new.txt": "turn\n", "pkg/pkg/a.txt": "one\n", "pkg/pkg/new.txt": null });
    // With no file of that name one level down, the restore fails and undoes nothing.
    const alone = await undo((dir) => put(dir, "pkg/a.txt", "one\n"), turn, () => {}, "pkg", files);
    expect(alone.outcome.threw).toContain("did not match any file");
    expect(alone.files).toEqual({ "pkg/a.txt": "turn\n", "pkg/new.txt": "turn\n", "pkg/pkg/a.txt": null, "pkg/pkg/new.txt": null });
  });
});
