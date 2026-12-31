/**
 * @covers LAND-04
 */
import { describe, test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { chooseMergeTarget, createTaskAutoMerge, landFallout, normalizePatch, worktreeDirtProbe, worktreeRealDirt, type GitRunResult, type LandSkipCode, type TaskMergeTarget } from "./task-automerge";
import { worktreeRegistrationLost } from "../../scripts/lib/git/worktree-registration";

/**
 * THE PROBE HAS THREE ANSWERS, NOT TWO. A folder whose `.git` is a `gitdir:`
 * file pointing into the void is not "a git status that did not answer": it
 * will NEVER answer, and reading it as dirty keeps it forever. The distinction
 * is fixed here without spawning git, and a plain git failure stays generic.
 */
describe("worktreeDirtProbe: registrazione persa", () => {
  test("`.git` file che punta a un gitdir inesistente → unregistered (nessun git spawnato)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "probe-unreg-"));
    try {
      writeFileSync(join(dir, ".git"), `gitdir: ${join(dir, "manca", ".git", "worktrees", "x")}\n`);
      expect(worktreeRegistrationLost(dir)).toBe(true);
      const calls: string[][] = [];
      const run = async (_cwd: string, args: string[]): Promise<GitRunResult> => { calls.push(args); return { code: 0, stdout: "", stderr: "" }; };
      expect(await worktreeDirtProbe(dir, run)).toEqual({ ok: false, unregistered: true, paths: [] });
      expect(calls).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("`.git` file che punta a un gitdir ESISTENTE → e' un checkout, si chiede a git", async () => {
    const dir = mkdtempSync(join(tmpdir(), "probe-reg-"));
    try {
      const gitDirPath = join(dir, "repo", ".git", "worktrees", "x");
      mkdirSync(gitDirPath, { recursive: true });
      mkdirSync(join(dir, "wt"));
      writeFileSync(join(dir, "wt", ".git"), `gitdir: ${gitDirPath}\n`);
      expect(worktreeRegistrationLost(join(dir, "wt"))).toBe(false);
      const clean = async (): Promise<GitRunResult> => ({ code: 0, stdout: "", stderr: "" });
      expect(await worktreeDirtProbe(join(dir, "wt"), clean)).toEqual({ ok: true, paths: [] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("senza il `.git` file, un git che non risponde resta il generico ok:false: una cartella senza `.git` puo' essere l'unica copia", async () => {
    const notRepo = async (): Promise<GitRunResult> => ({ code: 128, stdout: "", stderr: "fatal: not a git repository\n" });
    expect(await worktreeDirtProbe("/wt-che-non-esiste", notRepo)).toEqual({ ok: false, paths: [] });
    const lock = async (): Promise<GitRunResult> => ({ code: 128, stdout: "", stderr: "fatal: Unable to create '/x/.git/index.lock': File exists.\n" });
    expect(await worktreeDirtProbe("/wt-che-non-esiste", lock)).toEqual({ ok: false, paths: [] });
  });
});

const TARGET: TaskMergeTarget = { repoPath: "/repo", branch: "topics/lyrical-cobra", defaultBranch: "main" };

/** Build a fake git runner from per-subcommand canned responses; records calls. */
function fakeGit(responses: Record<string, Partial<GitRunResult>>) {
  const calls: string[][] = [];
  const run = async (_cwd: string, args: string[]): Promise<GitRunResult> => {
    calls.push(args);
    // Key on the first two tokens (e.g. "merge --abort" vs "merge --no-ff"), past any leading `-c key=value`.
    const sub = args[0] === "-c" ? args.slice(2) : args;
    const key = sub.slice(0, 2).join(" ");
    // `diff --quiet` defaults to "differs" (exit 1): an all-zero fake would claim
    // every branch's content is already on main (squash check in the land).
    const r = responses[sub.slice(0, 3).join(" ")] ?? responses[key] ?? responses[sub[0]] ?? (key === "diff --quiet" ? { code: 1 } : {});
    return { code: r.code ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  return { run, calls };
}

const CLEAN_PRECONDITIONS = {
  "symbolic-ref --short": { stdout: "main\n" },
  "status --porcelain": { stdout: "" },
  "rev-list --count": { stdout: "3\n" },
};

describe("task-automerge", () => {
  test("clean merge → 'merged', invoked with --no-ff", async () => {
    const git = fakeGit({
      ...CLEAN_PRECONDITIONS,
      "merge --no-ff": { code: 0 },
      "rev-parse --short": { stdout: "abc1234\n" },
    });
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: git.run });
    const res = await am.tryMerge("t1", "Titolo task");
    expect(res.status).toBe("merged");
    if (res.status === "merged") { expect(res.commit).toBe("abc1234"); expect(res.branch).toBe(TARGET.branch); }
    expect(git.calls.some((c) => c[0] === "merge" && c.includes("--no-ff"))).toBe(true);
  });

  test("merge conflict → 'conflict' and 'merge --abort' is called", async () => {
    const git = fakeGit({
      ...CLEAN_PRECONDITIONS,
      "merge --no-ff": { code: 1, stderr: "CONFLICT" },
      "diff --diff-filter=U": { stdout: "src/a.ts\n" },
    });
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: git.run });
    const res = await am.tryMerge("t1", "x");
    expect(res.status).toBe("conflict");
    expect(git.calls.some((c) => c[0] === "merge" && c.includes("--abort"))).toBe(true);
  });

  test("on main with staged files → 'skipped', never merges", async () => {
    const git = fakeGit({
      ...CLEAN_PRECONDITIONS,
      "diff --cached": { stdout: "src/foo.ts\n" },
    });
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: git.run });
    const res = await am.tryMerge("t1", "x");
    expect(res.status).toBe("skipped");
    expect(git.calls.some((c) => c[0] === "merge")).toBe(false);
  });

  test("untracked files alone do NOT stop the land: the status call asks git to ignore them", async () => {
    // A bare `status --porcelain` lists untracked files too, and counting them
    // turned any stray file in the owner's checkout into a permanent stop for
    // every land (17/09/2026: a spreadsheet in the repo root plus another
    // session's openspec folder). A merge never folds an untracked file into
    // anything — git refuses on its own if one would be overwritten — so the
    // gate must ask about TRACKED changes only. The fake cannot model git's
    // own filtering, so what is asserted is the flag that does it.
    const git = fakeGit({
      ...CLEAN_PRECONDITIONS,
      "merge --no-ff": { code: 0 },
      "rev-parse --short": { stdout: "abc1234\n" },
    });
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: git.run });
    const res = await am.tryMerge("t1", "x");
    expect(res.status).toBe("merged");
    // The guard only reads tracked diffs, so untracked files never enter it.
    expect(git.calls.some((c) => c[0] === "status")).toBe(false);
  });

  test("shared checkout on a dev branch → lands via a throwaway main worktree, landedNotLive", async () => {
    const git = fakeGit({
      "symbolic-ref --short": { stdout: "feature/x\n" },
      "rev-list --count": { stdout: "3\n" },
      "worktree add": { code: 0 },
      "merge --no-ff": { code: 0 },
      "rev-parse --short": { stdout: "abc1234\n" },
      "diff --name-only HEAD^1": { stdout: "server/foo.ts\n" },
    });
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: git.run });
    const res = await am.tryMerge("t1", "x");
    expect(res.status).toBe("merged");
    if (res.status === "merged") {
      expect(res.landedNotLive).toBe(true);
      expect(res.checkoutBranch).toBe("feature/x");
      expect(res.touchedServer).toBe(true);
    }
    // The shared checkout is NEVER merged into; the throwaway worktree is added then removed.
    expect(git.calls.some((c) => c[0] === "worktree" && c[1] === "add")).toBe(true);
    expect(git.calls.some((c) => c[0] === "worktree" && c[1] === "remove")).toBe(true);
  });

  test("a branch carrying another branch's commit NOT on main is refused whole: nothing picked, committed or merged", async () => {
    // The land used to cherry-pick the card's own commits alone. "Foreign" only
    // means "reachable from another local branch": on 17/11 (card 76d3e2ff)
    // those branches were the card's own earlier node rounds, the pick left
    // the fix out and the card closed as landed. Worktree path (shared
    // checkout on a dev branch).
    const calls: string[][] = [];
    const run = async (_cwd: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "symbolic-ref --short") return { code: 0, stdout: "feature/x\n", stderr: "" };
      if (key === "for-each-ref --format=%(refname)") {
        return { code: 0, stdout: "refs/heads/main\nrefs/heads/topics/altra-sessione\nrefs/heads/topics/t1\n", stderr: "" };
      }
      if (key === "rev-list --count") return { code: 0, stdout: args.includes("--stdin") ? "1\n" : "2\n", stderr: "" };
      if (key === "rev-list --reverse") return { code: 0, stdout: "fff111\naaa111\n", stderr: "" };
      if (key === "rev-list --no-merges") return { code: 0, stdout: args.includes("--stdin") ? "aaa111\n" : "", stderr: "" };
      if (key === "show --format=") return { code: 0, stdout: `diff --git a/${args[args.length - 1]} b/x\n+x\n`, stderr: "" };
      // Exit 1 = something staged: main lacks the foreign commit's content.
      if (key === "diff --cached") return { code: 1, stdout: "", stderr: "" };
      if (key === "log -1") return { code: 0, stdout: `${args[args.length - 1]}0 work of another round\n`, stderr: "" };
      if (key === "rev-parse --short") return { code: 0, stdout: "abc1234\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: run });
    const res = await am.tryMerge("t1", "x");
    if (res.status !== "skipped") throw new Error(`expected skipped, got ${res.status}`);
    expect(res.code).toBe("foreign-commits");
    // The reason names the commit that would have been left out.
    expect(res.reason).toContain("fff1110 work of another round");
    expect(res.reason).toContain("1 non sono su 'main'");
    // Only the foreign commit was probed; the own one was never picked.
    expect(calls.filter((c) => c[0] === "cherry-pick" && c[1] === "-n").map((c) => c[c.length - 1])).toEqual(["fff111"]);
    expect(calls.some((c) => c[0] === "commit")).toBe(false);
    expect(calls.some((c) => c[0] === "merge" && c.includes("--no-ff"))).toBe(false);
    // The throwaway worktree is still removed.
    expect(calls.some((c) => c[0] === "worktree" && c[1] === "remove")).toBe(true);
  });

  test("foreign commits already on main by content: the branch is not mixed, it is MERGED, not picked", async () => {
    // 05/09/2026: a `pull --rebase` on the shared checkout rewrote the unpushed
    // land merges; every card branch kept the originals, so `mine < total` and
    // the land cherry-picked the own commits onto a moved main and reported a
    // conflict the agent had not written. Ancestry said mixed, content said not.
    const calls: string[][] = [];
    let lastPick = "";
    const run = async (_cwd: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "symbolic-ref --short") return { code: 0, stdout: "main\n", stderr: "" };
      if (key === "status --porcelain") return { code: 0, stdout: "", stderr: "" };
      if (key === "for-each-ref --format=%(refname)") {
        return { code: 0, stdout: "refs/heads/main\nrefs/heads/topics/altra\nrefs/heads/topics/t1\n", stderr: "" };
      }
      // The probe runs on an isolated worktree detached at this sha (never on
      // the live checkout): both the lookup and the `worktree add` fall through
      // to the generic `{ code: 0 }` below, which the fake git treats as success.
      if (key === "rev-parse HEAD") return { code: 0, stdout: "deadbeef1234\n", stderr: "" };
      if (key === "rev-list --count") return { code: 0, stdout: args.includes("--stdin") ? "1\n" : "3\n", stderr: "" };
      // The probe's lists: every non-merge commit ahead, the own ones, and what
      // main gained since the foreign history left it (one replayed copy).
      if (key === "rev-list --reverse") return { code: 0, stdout: "fff111\nfff222\naaa111\n", stderr: "" };
      if (key === "rev-list --no-merges") return { code: 0, stdout: args.includes("--stdin") ? "aaa111\n" : "ccc111\n", stderr: "" };
      if (args[0] === "merge-base") return { code: 0, stdout: "base000\n", stderr: "" };
      // fff111's copy on main is ccc111: same diff, other blob ids and line numbers.
      if (key === "show --format=") {
        const sha = args[args.length - 1];
        if (sha === "ccc111") return { code: 0, stdout: "diff --git a/x b/x\nindex 1111..2222 100644\n@@ -10,2 +10,3 @@\n+riga\n", stderr: "" };
        if (sha === "fff111") return { code: 0, stdout: "diff --git a/x b/x\nindex 3333..4444 100644\n@@ -4,2 +4,3 @@\n+riga\n", stderr: "" };
        return { code: 0, stdout: `diff --git a/${sha} b/${sha}\n+${sha}\n`, stderr: "" };
      }
      if (args[0] === "cherry-pick" && args[1] === "-n") { lastPick = args[args.length - 1]!; return { code: 0, stdout: "", stderr: "" }; }
      // Nothing staged for the foreign commit the patch did not match: its content is on main too.
      if (key === "diff --cached") return { code: 0, stdout: "", stderr: "" };
      if (key === "merge --no-ff") return { code: 0, stdout: "", stderr: "" };
      if (key === "rev-parse --short") return { code: 0, stdout: "abc1234\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: run });
    const res = await am.tryMerge("t1", "x");
    expect(res.status).toBe("merged");
    // fff111 was recognised by its patch (no pick), fff222 by its stage (one pick);
    // the own commit was never picked, the branch was merged.
    expect(calls.filter((c) => c[0] === "cherry-pick" && c[1] === "-n").map((c) => c[c.length - 1])).toEqual(["fff222"]);
    expect(lastPick).toBe("fff222");
    expect(calls.some((c) => c[0] === "merge" && c.includes("--no-ff"))).toBe(true);
    expect(calls.some((c) => c[0] === "commit" && c.includes("-C"))).toBe(false);
    // And the probe left the checkout as it found it after the pick.
    expect(calls.filter((c) => c[0] === "reset" && c.includes("--hard")).length).toBe(1);
  });

  test("in-place land: foreign commits that DO bring content are all named, and the branch is not landed", async () => {
    const calls: string[][] = [];
    const run = async (_cwd: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "symbolic-ref --short") return { code: 0, stdout: "main\n", stderr: "" };
      if (key === "status --porcelain") return { code: 0, stdout: "", stderr: "" };
      if (key === "for-each-ref --format=%(refname)") {
        return { code: 0, stdout: "refs/heads/main\nrefs/heads/topics/altra\nrefs/heads/topics/t1\n", stderr: "" };
      }
      // The probe runs on an isolated worktree detached at this sha.
      if (key === "rev-parse HEAD") return { code: 0, stdout: "deadbeef1234\n", stderr: "" };
      if (key === "rev-list --count") return { code: 0, stdout: args.includes("--stdin") ? "1\n" : "3\n", stderr: "" };
      if (key === "rev-list --reverse") return { code: 0, stdout: "fff111\nfff222\naaa111\n", stderr: "" };
      if (key === "rev-list --no-merges") return { code: 0, stdout: args.includes("--stdin") ? "aaa111\n" : "", stderr: "" };
      if (key === "show --format=") return { code: 0, stdout: `diff --git a/${args[args.length - 1]} b/x\n+x\n`, stderr: "" };
      if (args[0] === "cherry-pick" && args[1] === "-n") return { code: 0, stdout: "", stderr: "" };
      // Both foreign commits stage something: main lacks them, the branch IS mixed.
      if (key === "diff --cached") return { code: 1, stdout: "", stderr: "" };
      if (key === "log -1") return { code: 0, stdout: `${args[args.length - 1]}0 subject ${args[args.length - 1]}\n`, stderr: "" };
      if (key === "rev-parse --short") return { code: 0, stdout: "abc1234\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: run });
    const res = await am.tryMerge("t1", "x");
    if (res.status !== "skipped") throw new Error(`expected skipped, got ${res.status}`);
    expect(res.code).toBe("foreign-commits");
    expect(res.reason).toContain("2 non sono su 'main'");
    expect(res.reason).toContain("fff1110 subject fff111");
    expect(res.reason).toContain("fff2220 subject fff222");
    // Every foreign commit is probed (no early stop), the own one never is.
    expect(calls.filter((c) => c[0] === "cherry-pick" && c[1] === "-n").map((c) => c[c.length - 1])).toEqual(["fff111", "fff222"]);
    // The probe leaves the shared checkout as it found it after each pick.
    expect(calls.filter((c) => c[0] === "reset" && c.includes("--hard")).length).toBe(2);
    expect(calls.some((c) => c[0] === "commit")).toBe(false);
    expect(calls.some((c) => c[0] === "merge" && c.includes("--no-ff"))).toBe(false);
  });

  test("git cannot list the foreign commits: refused as foreign-commits, never a blind merge", async () => {
    const calls: string[][] = [];
    const run = async (_cwd: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "symbolic-ref --short") return { code: 0, stdout: "main\n", stderr: "" };
      if (key === "status --porcelain") return { code: 0, stdout: "", stderr: "" };
      if (key === "for-each-ref --format=%(refname)") {
        return { code: 0, stdout: "refs/heads/main\nrefs/heads/topics/altra\nrefs/heads/topics/t1\n", stderr: "" };
      }
      if (key === "rev-list --count") return { code: 0, stdout: args.includes("--stdin") ? "1\n" : "3\n", stderr: "" };
      if (key === "rev-list --reverse") return { code: 128, stdout: "", stderr: "fatal: bad revision" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: run });
    const res = await am.tryMerge("t1", "x");
    if (res.status !== "skipped") throw new Error(`expected skipped, got ${res.status}`);
    expect(res.code).toBe("foreign-commits");
    expect(res.reason).toContain("git non ha saputo dire");
    expect(calls.some((c) => c[0] === "merge" && c.includes("--no-ff"))).toBe(false);
  });

  test("normalizePatch: blob ids and hunk line numbers do not count, the change does", () => {
    const a = "diff --git a/x b/x\nindex 1111..2222 100644\n--- a/x\n+++ b/x\n@@ -10,2 +10,3 @@\n ctx\n+riga\n";
    const b = "diff --git a/x b/x\nindex 3333..4444 100644\n--- a/x\n+++ b/x\n@@ -4,2 +4,3 @@\n ctx\n+riga\n";
    const c = "diff --git a/x b/x\nindex 3333..4444 100644\n--- a/x\n+++ b/x\n@@ -4,2 +4,3 @@\n ctx\n+altra riga\n";
    expect(normalizePatch(a)).toBe(normalizePatch(b));
    expect(normalizePatch(a)).not.toBe(normalizePatch(c));
    expect(normalizePatch("")).toBeNull();
    // A generated baseline's section does not count: 147a805ce and its copy on
    // main differed only there (05/09/2026), and they are the same change.
    const baseline = "diff --git a/scripts/identifier-language-baseline.json b/scripts/identifier-language-baseline.json\nindex 5..6 100644\n--- a/scripts/identifier-language-baseline.json\n+++ b/scripts/identifier-language-baseline.json\n@@ -1,2 +1,2 @@\n-  \"generated\": \"2026-09-04\",\n+  \"generated\": \"2026-09-05\",\n";
    expect(normalizePatch(a + baseline)).toBe(normalizePatch(b));
    expect(normalizePatch(baseline)).toBeNull();
  });

  test("worktree land: a foreign commit that stages NOTHING is on main, the branch is merged whole", async () => {
    // Twin of the in-place test above on the throwaway-worktree path: mixed by
    // ancestry, not by content, so a plain merge and no copied commit.
    const calls: string[][] = [];
    const run = async (_cwd: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "symbolic-ref --short") return { code: 0, stdout: "feature/x\n", stderr: "" };
      if (key === "for-each-ref --format=%(refname)") {
        return { code: 0, stdout: "refs/heads/main\nrefs/heads/topics/altra\nrefs/heads/topics/t1\n", stderr: "" };
      }
      if (key === "rev-list --count") return { code: 0, stdout: args.includes("--stdin") ? "1\n" : "2\n", stderr: "" };
      if (key === "rev-list --reverse") return { code: 0, stdout: "fff111\naaa111\n", stderr: "" };
      if (key === "rev-list --no-merges") return { code: 0, stdout: args.includes("--stdin") ? "aaa111\n" : "", stderr: "" };
      if (key === "show --format=") return { code: 0, stdout: `diff --git a/${args[args.length - 1]} b/x\n+x\n`, stderr: "" };
      if (key === "diff --cached") return { code: 0, stdout: "", stderr: "" }; // nothing staged
      if (key === "rev-parse --short") return { code: 0, stdout: "abc1234\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: run });
    expect((await am.tryMerge("t1", "x")).status).toBe("merged");
    expect(calls.filter((c) => c[0] === "cherry-pick" && c[1] === "-n").map((c) => c[c.length - 1])).toEqual(["fff111"]);
    expect(calls.some((c) => c[0] === "merge" && c.includes("--no-ff"))).toBe(true);
    expect(calls.some((c) => c[0] === "commit")).toBe(false);
    // The empty probe pick is cleaned up, the tree is not left half-applied.
    expect(calls.some((c) => c[0] === "cherry-pick" && c.includes("--quit"))).toBe(true);
  });

  test("a foreign commit whose probe pick FAILS is not on main: refused, not reported as a conflict", async () => {
    // A pick that fails (modify/delete on a file main lacks, or a content
    // clash) proves nothing is on main: the branch cannot be merged whole
    // without publishing that commit, so it is named instead.
    const calls: string[][] = [];
    const run = async (_cwd: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "symbolic-ref --short") return { code: 0, stdout: "feature/x\n", stderr: "" };
      if (key === "for-each-ref --format=%(refname)") {
        return { code: 0, stdout: "refs/heads/main\nrefs/heads/topics/altra\nrefs/heads/topics/t1\n", stderr: "" };
      }
      if (key === "rev-list --count") return { code: 0, stdout: args.includes("--stdin") ? "1\n" : "2\n", stderr: "" };
      if (key === "rev-list --reverse") return { code: 0, stdout: "fff111\naaa111\n", stderr: "" };
      if (key === "rev-list --no-merges") return { code: 0, stdout: args.includes("--stdin") ? "aaa111\n" : "", stderr: "" };
      if (key === "show --format=") return { code: 0, stdout: `diff --git a/${args[args.length - 1]} b/x\n+x\n`, stderr: "" };
      if (args[0] === "cherry-pick" && args[1] === "-n") return { code: 1, stdout: "", stderr: "CONFLICT (modify/delete): browserPaneFault.ts deleted in HEAD" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: run });
    const res = await am.tryMerge("t1", "x");
    if (res.status !== "skipped") throw new Error(`expected skipped, got ${res.status}`);
    expect(res.code).toBe("foreign-commits");
    // No `log` answer: the reason falls back to the short sha.
    expect(res.reason).toContain("fff111");
    expect(calls.some((c) => c[0] === "merge" && c.includes("--no-ff"))).toBe(false);
    expect(calls.some((c) => c[0] === "reset" && c.includes("--hard"))).toBe(true);
  });

  test("mixed by ancestry only, but the merge itself conflicts: a real conflict, aborted", async () => {
    // Control of the test above: the refusal must not swallow a genuine merge
    // conflict, which still goes back to the agent as `conflict`.
    const calls: string[][] = [];
    const run = async (_cwd: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "symbolic-ref --short") return { code: 0, stdout: "feature/x\n", stderr: "" };
      if (key === "for-each-ref --format=%(refname)") {
        return { code: 0, stdout: "refs/heads/main\nrefs/heads/topics/altra\nrefs/heads/topics/t1\n", stderr: "" };
      }
      if (key === "rev-list --count") return { code: 0, stdout: args.includes("--stdin") ? "1\n" : "2\n", stderr: "" };
      if (key === "rev-list --reverse") return { code: 0, stdout: "fff111\naaa111\n", stderr: "" };
      if (key === "rev-list --no-merges") return { code: 0, stdout: args.includes("--stdin") ? "aaa111\n" : "", stderr: "" };
      if (key === "show --format=") return { code: 0, stdout: `diff --git a/${args[args.length - 1]} b/x\n+x\n`, stderr: "" };
      if (key === "diff --cached") return { code: 0, stdout: "", stderr: "" };
      if (key === "merge --no-ff") return { code: 1, stdout: "", stderr: "CONFLICT (content): Merge conflict in src/a.ts" };
      if (key === "diff --diff-filter=U") return { code: 0, stdout: "src/a.ts\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: run });
    expect((await am.tryMerge("t1", "x")).status).toBe("conflict");
    expect(calls.some((c) => c[0] === "merge" && c.includes("--abort"))).toBe(true);
  });

  test("due migration con lo STESSO numero: il land si ferma prima di rompere il DB in silenzio", async () => {
    // `schema_migrations.version` e' chiave primaria intera e il runner fa
    // `if (applied.has(version)) continue`: salta per NUMERO, senza dire niente.
    // La seconda 089 non si applicherebbe MAI, mentre il codice che la presuppone
    // atterra lo stesso — guasto invisibile al land, visibile in produzione.
    // Misurato il 10/08: DUE collisioni in una sera, con N card in parallelo.
    const calls: string[][] = [];
    const run = async (_cwd: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "symbolic-ref --short") return { code: 0, stdout: "main\n", stderr: "" };
      if (key === "status --porcelain") return { code: 0, stdout: "", stderr: "" };
      if (key === "rev-list --count") return { code: 0, stdout: "3\n", stderr: "" };
      if (key === "ls-tree -r") {
        const ref = args[3];
        return ref === "main"
          ? { code: 0, stdout: "runtime/db/migrations/089-retirements.sql\n", stderr: "" }
          : { code: 0, stdout: "runtime/db/migrations/089-task-dispatch-weight.sql\n", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: run });
    const res = await am.tryMerge("t1", "x");
    expect(res.status).toBe("skipped");
    if (res.status === "skipped") {
      expect(res.reason).toContain("089");
      expect(res.reason).toContain("Rinumera");
    }
    // E si ferma PRIMA di toccare main.
    expect(calls.some((c) => c[0] === "merge" || c[0] === "cherry-pick")).toBe(false);
  });

  test("stesso numero, stesso file: e' lo storico condiviso, non una collisione", async () => {
    // Il controllo del test qui sopra: un ramo che eredita le migration di main
    // senza aggiungerne deve passare, o il cancello bloccherebbe ogni land.
    const run = async (_cwd: string, args: string[]) => {
      const key = args.slice(0, 2).join(" ");
      if (key === "symbolic-ref --short") return { code: 0, stdout: "main\n", stderr: "" };
      if (key === "status --porcelain") return { code: 0, stdout: "", stderr: "" };
      if (key === "rev-list --count") return { code: 0, stdout: "3\n", stderr: "" };
      if (key === "ls-tree -r") return { code: 0, stdout: "runtime/db/migrations/089-retirements.sql\n", stderr: "" };
      if (key === "merge --no-ff") return { code: 0, stdout: "", stderr: "" };
      if (key === "rev-parse --short") return { code: 0, stdout: "abc1234\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: run });
    expect((await am.tryMerge("t1", "x")).status).toBe("merged");
  });

  test("due timestamp DIVERSI non sono una collisione: il numero e' tutto il prefisso", async () => {
    // Il difetto che chiude, misurato il 12/08 su `ddf66270` e `b06bb837`: il
    // numero si leggeva con `file.slice(0, 3)`, e col prefisso timestamp
    // introdotto lo stesso giorno OGNI migration del 2026 finiva sotto la chiave
    // `202`. Bastava che main e il ramo avessero migration diverse — cioe' il
    // caso NORMALE di un ramo in review mentre main va avanti — perche' il
    // cancello gridasse collisione. Diciotto consegne sono rimaste fuori da main
    // per questo, e il messaggio accusava un file che era gia' atterrato.
    const run = async (_cwd: string, args: string[]) => {
      const key = args.slice(0, 2).join(" ");
      if (key === "symbolic-ref --short") return { code: 0, stdout: "main\n", stderr: "" };
      if (key === "status --porcelain") return { code: 0, stdout: "", stderr: "" };
      if (key === "rev-list --count") return { code: 0, stdout: "3\n", stderr: "" };
      if (key === "ls-tree -r") {
        const ref = args[3];
        // main ha una migration in piu' del ramo: e' la vita normale di una card
        // che aspetta la review.
        return ref === "main"
          ? {
              code: 0,
              stdout:
                "runtime/db/migrations/20260812094300-notification-log.sql\n" +
                "runtime/db/migrations/20260812120000-preview-retired.sql\n",
              stderr: "",
            }
          : { code: 0, stdout: "runtime/db/migrations/20260812094300-notification-log.sql\n", stderr: "" };
      }
      if (key === "merge --no-ff") return { code: 0, stdout: "", stderr: "" };
      if (key === "rev-parse --short") return { code: 0, stdout: "abc1234\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: run });
    expect((await am.tryMerge("t1", "x")).status).toBe("merged");
  });

  test("due timestamp UGUALI con nomi diversi NON sono una collisione: il registro conta i nomi", async () => {
    // Scritto al contrario la prima volta, il 12/08, e vale la pena dire perche':
    // sembra ovvio che due file con lo stesso numero siano un guasto. Lo erano
    // finche' `schema_migrations` aveva `version` come chiave primaria e il
    // runner saltava per NUMERO. Oggi la chiave e' il NOME
    // (`scripts/lib/db/db.ts`: `name TEXT PRIMARY KEY`, e il salto e' `applied.has(file)`),
    // quindi due migration nate nello stesso SECONDO in due worktree che non si
    // vedevano si applicano ENTRAMBE: nessuna delle due dipende dall'altra, e non
    // c'e' nessun ordine atteso da rompere.
    //
    // Il contatore a tre cifre resta un guasto, ed e' il test qui sopra: li' il
    // numero uno se lo SCEGLIE credendolo libero, quindi due nomi sullo stesso
    // numero vogliono dire che qualcuno contava su un ordine che e' gia' saltato.
    const run = async (_cwd: string, args: string[]) => {
      const key = args.slice(0, 2).join(" ");
      if (key === "symbolic-ref --short") return { code: 0, stdout: "main\n", stderr: "" };
      if (key === "status --porcelain") return { code: 0, stdout: "", stderr: "" };
      if (key === "rev-list --count") return { code: 0, stdout: "3\n", stderr: "" };
      if (key === "ls-tree -r") {
        const ref = args[3];
        return ref === "main"
          ? { code: 0, stdout: "runtime/db/migrations/20260812094300-notification-log.sql\n", stderr: "" }
          : { code: 0, stdout: "runtime/db/migrations/20260812094300-altra-cosa.sql\n", stderr: "" };
      }
      if (key === "merge --no-ff") return { code: 0, stdout: "", stderr: "" };
      if (key === "rev-parse --short") return { code: 0, stdout: "abc1234\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: run });
    expect((await am.tryMerge("t1", "x")).status).toBe("merged");
  });

  test("un branch che non porta NIENTE di suo resta rifiutato", async () => {
    // Il controllo del test qui sopra: raccogliere i propri commit non deve
    // diventare «landa comunque». Zero commit suoi = niente da landare.
    const calls: string[][] = [];
    const run = async (_cwd: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "symbolic-ref --short") return { code: 0, stdout: "feature/x\n", stderr: "" };
      if (key === "for-each-ref --format=%(refname)") {
        return { code: 0, stdout: "refs/heads/main\nrefs/heads/topics/altra\nrefs/heads/topics/t1\n", stderr: "" };
      }
      if (key === "rev-list --count") return { code: 0, stdout: args.includes("--stdin") ? "0\n" : "13\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: run });
    const res = await am.tryMerge("t1", "x");
    expect(res.status).toBe("skipped");
    if (res.status === "skipped") expect(res.reason).toContain("NESSUNO");
    expect(calls.some((c) => c[0] === "cherry-pick" || c[0] === "merge")).toBe(false);
  });

  test("il branch porta SOLO i suoi commit → il cancello lascia passare", async () => {
    // Il controllo del test qui sopra: se il cancello scattasse sempre, questo
    // fallirebbe. Stessa forma, ma nessun commit ereditato.
    const calls: string[][] = [];
    const run = async (_cwd: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "symbolic-ref --short") return { code: 0, stdout: "main\n", stderr: "" };
      if (key === "status --porcelain") return { code: 0, stdout: "", stderr: "" };
      if (key === "for-each-ref --format=%(refname)") {
        return { code: 0, stdout: "refs/heads/main\nrefs/heads/topics/altra-sessione\nrefs/heads/topics/t1\n", stderr: "" };
      }
      if (key === "rev-list --count") return { code: 0, stdout: "3\n", stderr: "" }; // own === total
      if (key === "rev-parse --short") return { code: 0, stdout: "abc1234\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: run });
    const res = await am.tryMerge("t1", "x");
    expect(res.status).toBe("merged");
    expect(calls.some((c) => c[0] === "merge")).toBe(true);
  });

  /**
   * Il guasto dell'11/08 (card `2e6964cb`), nella sua forma minima.
   *
   * Il branch è AVANTI rispetto a main, ma togliendo i commit raggiungibili
   * dagli altri rami non ne resta nessuno — succede appena un ramo nasce da un
   * altro, o due card lavorano vicine. Quella risposta vuota veniva letta come
   * «niente da fare», e la card restava in Done col codice fuori da main.
   */
  test("commit propri VUOTI ma branch avanti → skipped 'unisolable', non un merge e non 'nothing'", async () => {
    const calls: string[][] = [];
    const run = async (_cwd: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "symbolic-ref --short") return { code: 0, stdout: "main\n", stderr: "" };
      if (key === "status --porcelain") return { code: 0, stdout: "", stderr: "" };
      if (key === "for-each-ref --format=%(refname)") {
        return { code: 0, stdout: "refs/heads/main\nrefs/heads/topics/vicina\nrefs/heads/topics/lyrical-cobra\n", stderr: "" };
      }
      // 27 commit avanti, ZERO dopo la sottrazione: la forma esatta del guasto.
      if (key === "rev-list --count") return { code: 0, stdout: args.includes("--stdin") ? "0\n" : "27\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: run });
    const res = await am.tryMerge("t1", "x");
    expect(res.status).toBe("skipped");
    if (res.status !== "skipped") throw new Error("expected skipped");
    // Il codice è ciò che la board legge per decidere dove finisce la card.
    expect(res.code).toBe("unisolable");
    // E la frase deve DISTINGUERE le due cose che prima collassavano in una.
    expect(res.reason).toContain("non so quali siano i suoi");
    expect(res.reason).toContain("niente da portare");
    expect(calls.some((c) => c[0] === "merge")).toBe(false);
    expect(calls.some((c) => c[0] === "worktree")).toBe(false);
  });

  test("«non lo so» ≠ «già tutto dentro»: due esiti diversi per due domande diverse", async () => {
    // Il controllo del test qui sopra. Stesso repo, unica differenza: il branch
    // non è avanti. Quella è la consegna già dentro main — `nothing`, e la card
    // resta legittimamente chiusa.
    const git = fakeGit({
      "symbolic-ref --short": { stdout: "main\n" },
      "status --porcelain": { stdout: "" },
      "for-each-ref --format=%(refname)": { stdout: "refs/heads/main\nrefs/heads/topics/vicina\n" },
      "rev-list --count": { stdout: "0\n" },
    });
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: git.run });
    const res = await am.tryMerge("t1", "x");
    expect(res.status).toBe("nothing");
  });

  test("la sottrazione non risponde (git in errore) → 'unisolable', mai un merge alla cieca", async () => {
    // `null` = non contabile. Prima cadeva nel silenzio e il land proseguiva a
    // mergiare il branch INTERO: cioè, se git singhiozzava, si pubblicava anche
    // il lavoro di un'altra sessione — l'esatto contrario del cancello.
    const calls: string[][] = [];
    const run = async (_cwd: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "symbolic-ref --short") return { code: 0, stdout: "main\n", stderr: "" };
      if (key === "status --porcelain") return { code: 0, stdout: "", stderr: "" };
      if (key === "for-each-ref --format=%(refname)") {
        return { code: 0, stdout: "refs/heads/main\nrefs/heads/topics/vicina\n", stderr: "" };
      }
      if (key === "rev-list --count") {
        return args.includes("--stdin")
          ? { code: 128, stdout: "", stderr: "fatal: bad revision" }
          : { code: 0, stdout: "13\n", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: run });
    const res = await am.tryMerge("t1", "x");
    if (res.status !== "skipped") throw new Error(`expected skipped, got ${res.status}`);
    expect(res.code).toBe("unisolable");
    expect(calls.some((c) => c[0] === "merge")).toBe(false);
  });

  test("nemmeno gli ALTRI branch sono elencabili → 'unisolable'", async () => {
    const calls: string[][] = [];
    const run = async (_cwd: string, args: string[]) => {
      calls.push(args);
      const key = args.slice(0, 2).join(" ");
      if (key === "symbolic-ref --short") return { code: 0, stdout: "main\n", stderr: "" };
      if (key === "status --porcelain") return { code: 0, stdout: "", stderr: "" };
      if (key === "for-each-ref --format=%(refname)") return { code: 1, stdout: "", stderr: "fatal: not a git repository" };
      if (key === "rev-list --count") return { code: 0, stdout: "3\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: run });
    const res = await am.tryMerge("t1", "x");
    if (res.status !== "skipped") throw new Error(`expected skipped, got ${res.status}`);
    expect(res.code).toBe("unisolable");
    expect(calls.some((c) => c[0] === "merge")).toBe(false);
  });

  test("in-place land on main reports landedNotLive false", async () => {
    const git = fakeGit({
      ...CLEAN_PRECONDITIONS,
      "merge --no-ff": { code: 0 },
      "rev-parse --short": { stdout: "abc1234\n" },
    });
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: git.run });
    const res = await am.tryMerge("t1", "x");
    if (res.status !== "merged") throw new Error(`expected merged, got ${res.status}`);
    expect(res.landedNotLive).toBe(false);
    expect(res.checkoutBranch).toBe("main");
    expect(git.calls.some((c) => c[0] === "worktree")).toBe(false);
  });

  test("worktree land conflict → 'conflict', aborts, still removes the worktree", async () => {
    const git = fakeGit({
      "symbolic-ref --short": { stdout: "feature/x\n" },
      "rev-list --count": { stdout: "3\n" },
      "worktree add": { code: 0 },
      "merge --no-ff": { code: 1, stderr: "CONFLICT" },
      "diff --diff-filter=U": { stdout: "src/a.ts\n" },
    });
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: git.run });
    const res = await am.tryMerge("t1", "x");
    expect(res.status).toBe("conflict");
    expect(git.calls.some((c) => c[0] === "merge" && c.includes("--abort"))).toBe(true);
    expect(git.calls.some((c) => c[0] === "worktree" && c[1] === "remove")).toBe(true);
  });

  test("main already checked out in a sibling (worktree list) → merged there, not live, no `worktree add`", async () => {
    const git = fakeGit({
      "symbolic-ref --short": { stdout: "feature/x\n" },
      "rev-list --count": { stdout: "3\n" },
      "worktree list": { stdout: "worktree /repo/main\nHEAD abc\nbranch refs/heads/main\n" },
      "worktree add": { code: 1, stderr: "fatal: 'main' is already checked out" },
    });
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: git.run });
    const res = await am.tryMerge("t1", "x");
    expect(res.status).toBe("merged");
    expect(git.calls.some((c) => c[0] === "worktree" && c[1] === "add")).toBe(false);
  });

  test("main open in a sibling worktree → merges there, never `worktree add`", async () => {
    const git = fakeGit({
      "symbolic-ref --short": { stdout: "feature/x\n" },
      "rev-list --count": { stdout: "3\n" },
      "worktree list": { stdout: "worktree /repo/main\nHEAD abc\nbranch refs/heads/main\n\nworktree /repo/feat\nHEAD def\nbranch refs/heads/feature/x\n" },
      "merge --no-ff": { code: 0 },
    });
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: git.run });
    const res = await am.tryMerge("t1", "x");
    expect(res.status).toBe("merged");
    expect(git.calls.some((c) => c[0] === "worktree" && c[1] === "add")).toBe(false);
  });

  test("no commits ahead of main → 'nothing'", async () => {
    const git = fakeGit({
      "symbolic-ref --short": { stdout: "main\n" },
      "status --porcelain": { stdout: "" },
      "rev-list --count": { stdout: "0\n" },
    });
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: git.run });
    const res = await am.tryMerge("t1", "x");
    expect(res.status).toBe("nothing");
    expect(git.calls.some((c) => c[0] === "merge")).toBe(false);
  });

  test("branch missing (rev-list fails) → 'skipped'", async () => {
    const git = fakeGit({
      "symbolic-ref --short": { stdout: "main\n" },
      "status --porcelain": { stdout: "" },
      "rev-list --count": { code: 128, stderr: "unknown revision" },
    });
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: git.run });
    const res = await am.tryMerge("t1", "x");
    expect(res.status).toBe("skipped");
  });

  test("no worktree/branch (resolve → null) → 'skipped'", async () => {
    const git = fakeGit({});
    const am = createTaskAutoMerge({ resolveTaskMerge: () => null, runGit: git.run });
    const res = await am.tryMerge("t1", "x");
    expect(res.status).toBe("skipped");
    expect(git.calls.length).toBe(0);
  });

  test("merged landing that touches client/ → touchedClient true + repoPath", async () => {
    const git = fakeGit({
      ...CLEAN_PRECONDITIONS,
      "merge --no-ff": { code: 0 },
      "rev-parse --short": { stdout: "abc1234\n" },
      "diff --name-only HEAD^1": { stdout: "client/src/App.tsx\nserver/foo.ts\n" },
    });
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: git.run });
    const res = await am.tryMerge("t1", "x");
    expect(res.status).toBe("merged");
    if (res.status === "merged") {
      expect(res.touchedClient).toBe(true);
      expect(res.repoPath).toBe(TARGET.repoPath);
    }
  });

  test("merged landing flags per area: server.ts root file and desktop-tauri/", async () => {
    const git = fakeGit({
      ...CLEAN_PRECONDITIONS,
      "merge --no-ff": { code: 0 },
      "rev-parse --short": { stdout: "abc1234\n" },
      "diff --name-only HEAD^1": { stdout: "server.ts\ndesktop-tauri/src-tauri/src/lib.rs\nREADME.md\n" },
    });
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: git.run });
    const res = await am.tryMerge("t1", "x");
    if (res.status !== "merged") throw new Error(`expected merged, got ${res.status}`);
    expect(res.touchedServer).toBe(true);
    expect(res.touchedNative).toBe(true);
    expect(res.touchedClient).toBe(false);
    // "serverless" name must not fool the prefix check.
    const git2 = fakeGit({
      ...CLEAN_PRECONDITIONS,
      "merge --no-ff": { code: 0 },
      "rev-parse --short": { stdout: "abc1234\n" },
      "diff --name-only HEAD^1": { stdout: "serverless.md\nclient/src/App.tsx\n" },
    });
    const am2 = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: git2.run });
    const res2 = await am2.tryMerge("t1", "x");
    if (res2.status !== "merged") throw new Error("expected merged");
    expect(res2.touchedServer).toBe(false);
    expect(res2.touchedClient).toBe(true);
  });

  test("worktreeRealDirt: junk excluded, tracked+real untracked counted, rename/quoted parsed", async () => {
    const run = async (_cwd: string, _args: string[]): Promise<GitRunResult> => ({
      code: 0,
      stdout: [
        " M desktop-tauri/src-tauri/src/lib.rs",
        "?? .topics-daemon/daemon-process.lock",
        "?? graphify-out/graph.json",
        "?? .claude-task-summary.md",
        '?? "file with spaces.txt"',
      ].join("\n") + "\n",
      stderr: "",
    });
    expect(await worktreeRealDirt("/wt", run)).toEqual([
      "desktop-tauri/src-tauri/src/lib.rs",
      "file with spaces.txt",
    ]);
    // status failure → empty (the gate must never hard-fail on a git hiccup)
    const boom = async (): Promise<GitRunResult> => ({ code: 128, stdout: "", stderr: "not a repo" });
    expect(await worktreeRealDirt("/wt", boom)).toEqual([]);
    // fully committed worktree → empty
    const clean = async (): Promise<GitRunResult> => ({ code: 0, stdout: "", stderr: "" });
    expect(await worktreeRealDirt("/wt", clean)).toEqual([]);
  });

  test("merged landing that only touches server/ → touchedClient false", async () => {
    const git = fakeGit({
      ...CLEAN_PRECONDITIONS,
      "merge --no-ff": { code: 0 },
      "rev-parse --short": { stdout: "abc1234\n" },
      "diff --name-only HEAD^1": { stdout: "server/foo.ts\nREADME.md\n" },
    });
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: git.run });
    const res = await am.tryMerge("t1", "x");
    if (res.status === "merged") expect(res.touchedClient).toBe(false);
    else throw new Error(`expected merged, got ${res.status}`);
  });

  test("buildClient rides the same per-repo queue as merges", async () => {
    let active = 0;
    let maxActive = 0;
    const enter = async () => {
      active++; maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
    };
    const run = async (_cwd: string, args: string[]): Promise<GitRunResult> => {
      await enter();
      if (args.slice(0, 2).join(" ") === "symbolic-ref --short") return { code: 0, stdout: "main\n", stderr: "" };
      if (args.slice(0, 2).join(" ") === "status --porcelain") return { code: 0, stdout: "", stderr: "" };
      if (args.slice(0, 2).join(" ") === "rev-list --count") return { code: 0, stdout: "0\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const runBuild = async (_cwd: string): Promise<GitRunResult> => {
      await enter();
      return { code: 0, stdout: "built", stderr: "" };
    };
    // The bundle check is stubbed out: this test is about the queue, and the
    // real one would look at a `public/` that no fake repo has (see
    // task-automerge-build-artifact.test.ts for the check itself).
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: run, runBuild, verifyBundle: () => null });
    const [, , build] = await Promise.all([
      am.tryMerge("a", "x"),
      am.tryMerge("b", "y"),
      am.buildClient(TARGET.repoPath),
    ]);
    expect(maxActive).toBe(1);
    expect(build.code).toBe(0);
  });

  test("serializes per repo path (no overlapping git ops on the same repo)", async () => {
    let active = 0;
    let maxActive = 0;
    const run = async (_cwd: string, args: string[]): Promise<GitRunResult> => {
      active++; maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      if (args.slice(0, 2).join(" ") === "symbolic-ref --short") return { code: 0, stdout: "main\n", stderr: "" };
      if (args.slice(0, 2).join(" ") === "status --porcelain") return { code: 0, stdout: "", stderr: "" };
      if (args.slice(0, 2).join(" ") === "rev-list --count") return { code: 0, stdout: "0\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const am = createTaskAutoMerge({ resolveTaskMerge: () => TARGET, runGit: run });
    await Promise.all([am.tryMerge("a", "x"), am.tryMerge("b", "y"), am.tryMerge("c", "z")]);
    expect(maxActive).toBe(1);
  });
});

/**
 * La regola che chiude il guasto, provata senza un repo e senza una board: dal
 * PERCHÉ il land non è riuscito a DOVE finisce la card.
 */
describe("landFallout — un land fallito non lascia la card in Done", () => {
  test("l'unico esito che lascia la card chiusa è «non c'era niente da atterrare»", () => {
    expect(landFallout("no-branch").status).toBe(null);
    // A reaped branch with no delivery commit is the same innocuous case: the
    // card never delivered code, so nothing can have been lost (89a87bbf,
    // 2026-09-05: done -> land -> review, on every approval). With a delivery
    // commit the missing branch stays a failure.
    expect(landFallout("branch-missing", { deliveryCommit: null }).status).toBe(null);
    // Not stated (the caller did not look) or a commit recorded: still a failure.
    expect(landFallout("branch-missing").status).toBe("review");
    expect(landFallout("branch-missing", { deliveryCommit: "abc1234" }).status).toBe("review");
  });

  test("ogni altro esito TOGLIE la card da Done, con una ragione da scrivere nello stato", () => {
    const codes: LandSkipCode[] = [
      "unisolable", "foreign-commits", "branch-missing", "repo-unresolved",
      "dirty-checkout", "worktree-add-failed", "internal-error",
    ];
    for (const code of codes) {
      const f = landFallout(code);
      expect(f.status).not.toBe(null);
      // La ragione finisce nella riga di storico: vuota vorrebbe dire di nuovo
      // «lo stato non dice perché», cioè il guasto.
      expect(f.reason.length).toBeGreaterThan(0);
    }
  });

  test("colpa del RAMO → torna all'agente con l'istruzione di rebase; colpa dell'OSPITE → torna all'umano", () => {
    // Il ramo è riparabile dall'agente: stessa strada del conflitto.
    for (const code of ["unisolable", "foreign-commits"] as LandSkipCode[]) {
      const f = landFallout(code);
      expect(f.status).toBe("in_progress");
      expect(f.resume).toContain("git rebase main");
      // Il merge di main dentro il ramo NON toglie il problema: tre card ci
      // sono rimaste incastrate quando l'istruzione lo suggeriva.
      expect(f.resume).not.toContain("git merge main");
    }
    // Albero sporco, worktree non creabile, checkout introvabile: l'agente non
    // può farci niente.
    for (const code of ["dirty-checkout", "worktree-add-failed", "branch-missing", "repo-unresolved"] as LandSkipCode[]) {
      const f = landFallout(code);
      expect(f.status).toBe("review");
      expect(f.resume).toBeUndefined();
    }
  });

  test("un codice sconosciuto sbaglia verso il RITIRO, mai verso il lasciarla chiusa", () => {
    // Uno `skipped` costruito altrove, o un codice nuovo aggiunto senza passare
    // di qui: il difetto da non ripetere è una card chiusa col codice fuori.
    expect(landFallout(undefined).status).toBe("review");
    expect(landFallout("qualcosa-di-nuovo" as LandSkipCode).status).toBe("review");
  });
});

/**
 * L'agente è UN MODO di trovare il ramo, non l'unico.
 *
 * Misurato la notte del 12/08 su `ee5ebbb4`: `delivery_branch` esisteva
 * (`topics/transient-berry`, 7fd16448), il suo worktree esisteva, mancava solo
 * `assigned_topic_id` — l'agente rilasciato a fine turno. Il land ha risposto
 * «nessun worktree/branch per il task (in-place o non dispatchato)», codice
 * `no-branch`, e la card è rimasta in Done col codice fuori da main.
 */
describe("chooseMergeTarget — il ramo si trova dalla CARD, non solo dall'agente", () => {
  const LIVE: TaskMergeTarget = { repoPath: "/repo", branch: "topics/lyrical-cobra", defaultBranch: "main" };

  test("il worktree vivo vince quando c'è", () => {
    const c = chooseMergeTarget(LIVE, { repoPath: "/repo", branch: "topics/altro" });
    expect(c.target).toEqual(LIVE);
    if (c.target) expect(c.via).toBe("worktree");
  });

  test("agente rilasciato ma ramo dichiarato → si atterra lo stesso, via consegna", () => {
    const c = chooseMergeTarget(null, { repoPath: "/repo", branch: "topics/transient-berry" });
    expect(c.target).toEqual({ repoPath: "/repo", branch: "topics/transient-berry", defaultBranch: "main" });
    if (c.target) expect(c.via).toBe("delivery");
  });

  test("ramo dichiarato ma checkout introvabile → NON è «no-branch»: la card lascia Done", () => {
    const c = chooseMergeTarget(null, { repoPath: null, branch: "topics/transient-berry" });
    expect(c.target).toBe(null);
    if (c.target === null) {
      expect(c.code).toBe("repo-unresolved");
      // Il messaggio deve dire cosa manca DAVVERO: il ramo c'è, il checkout no.
      expect(c.reason).toContain("topics/transient-berry");
      expect(landFallout(c.code).status).toBe("review");
    }
  });

  test("né worktree né ramo dichiarato → «no-branch», l'unico caso che resta chiuso", () => {
    for (const declared of [null, undefined, { repoPath: "/repo", branch: null }, { repoPath: "/repo", branch: "  " }]) {
      const c = chooseMergeTarget(null, declared);
      expect(c.target).toBe(null);
      if (c.target === null) expect(c.code).toBe("no-branch");
    }
  });
});

describe("tryMerge senza agente — la consegna col ramo intatto resta landabile", () => {
  const DECLARED = { repoPath: "/repo", branch: "topics/transient-berry" };

  test("assigned_topic_id NULL + delivery_branch valido → merged", async () => {
    const git = fakeGit({
      ...CLEAN_PRECONDITIONS,
      "merge --no-ff": { code: 0 },
      "rev-parse --short": { stdout: "abc1234\n" },
    });
    const am = createTaskAutoMerge({
      resolveTaskMerge: () => null,          // l'agente non c'è più
      declaredDelivery: () => DECLARED,      // ma la card il ramo lo dichiara
      runGit: git.run,
    });
    const res = await am.tryMerge("t1", "Land in raffica", { branch: DECLARED.branch, commit: null });
    expect(res.status).toBe("merged");
    if (res.status === "merged") {
      expect(res.branch).toBe(DECLARED.branch);
      expect(res.repoPath).toBe("/repo");
      // Ramo vivo e ramo consegnato coincidono: niente da segnalare al reviewer.
      expect(res.deliveryDrift).toBe(null);
    }
  });

  test("ramo dichiarato che nel repo non esiste più → 'branch-missing', non 'no-branch'", async () => {
    const git = fakeGit({
      "symbolic-ref --short": { stdout: "main\n" },
      "status --porcelain": { stdout: "" },
      "rev-list --count": { code: 128, stderr: "fatal: unknown revision" },
    });
    const am = createTaskAutoMerge({
      resolveTaskMerge: () => null,
      declaredDelivery: () => DECLARED,
      runGit: git.run,
    });
    const res = await am.tryMerge("t1", "x", { branch: DECLARED.branch, commit: null });
    expect(res.status).toBe("skipped");
    // Il land davvero impossibile NON lascia la card in Done.
    if (res.status === "skipped") expect(landFallout(res.code).status).toBe("review");
  });

  test("ramo POTATO ma commit dentro main: e' atterrato, non e' un land fallito", async () => {
    // Il difetto, misurato il 12/08 su `d0777424`: dopo un land riuscito il ramo
    // viene potato. Da quel momento chiudere la card faceva ripartire un land
    // che non trovava piu' il ramo, rispondeva `branch-missing` e la rimandava in
    // review. La card non si poteva chiudere, e restava li' a sembrare una
    // decisione da prendere. Il commit sopravvive al ramo ed e' la prova.
    const git = fakeGit({
      "symbolic-ref --short": { stdout: "main\n" },
      "status --porcelain": { stdout: "" },
      "rev-list --count": { code: 128, stderr: "fatal: unknown revision" },
      "merge-base --is-ancestor": { code: 0, stdout: "" },
      // The work is still there: git answers where it started (and it changed no file the fake lists).
      "hash-object -t": { stdout: "4b825dc642cb6eb9a060e54bf8d69288fbee4904\n" },
    });
    const am = createTaskAutoMerge({
      resolveTaskMerge: () => null,
      declaredDelivery: () => DECLARED,
      runGit: git.run,
    });
    const res = await am.tryMerge("t1", "x", { branch: DECLARED.branch, commit: "c2d20879aaaabbbbccccddddeeeeffff00001111" });
    expect(res.status).toBe("nothing");
  });

  test("ramo potato e NESSUN commit di consegna: il merge del land basta da solo", async () => {
    // Il difetto che questo chiude, misurato il 18/08 su `171b787d`: la prova
    // per commit del test qui sopra pretende `delivery.commit`, e quella colonna
    // restava vuota su 9 card su 10. Senza sha la domanda non si faceva: si
    // cadeva su `branch-missing`, e la card veniva RIAPERTA — due volte, ogni
    // volta che qualcuno la chiudeva — mentre il merge `a89990ecb` era su main
    // da giorni.
    const git = fakeGit({
      "symbolic-ref --short": { stdout: "main\n" },
      "status --porcelain": { stdout: "" },
      "rev-list --count": { code: 128, stderr: "fatal: unknown revision" },
      // Il merge del land, che porta il nome della card e sopravvive al ramo.
      log: { stdout: "a89990ecb1111222233334444555566667777888\n" },
    });
    const am = createTaskAutoMerge({
      resolveTaskMerge: () => null,
      declaredDelivery: () => DECLARED,
      runGit: git.run,
    });
    const res = await am.tryMerge("t1", "x", { branch: DECLARED.branch, commit: null });
    expect(res.status).toBe("nothing");
    // E la domanda deve essere quella giusta: solo i MERGE, e per nome della
    // card. Senza `--merges` un commit qualunque che citi l'id passerebbe per un
    // atterraggio.
    const log = git.calls.find((a) => a[0] === "log");
    expect(log).toBeDefined();
    expect(log).toContain("--merges");
    expect(log).toContain("--grep=merge task t1");
  });

  test("ramo potato, nessun commit e NESSUN merge: resta un land fallito", async () => {
    // Il rovescio del caso qui sopra. La seconda prova non deve diventare
    // «chiudi comunque»: senza merge e senza commit non sappiamo niente, e
    // l'unica risposta sicura è rimandare la card indietro.
    const git = fakeGit({
      "symbolic-ref --short": { stdout: "main\n" },
      "status --porcelain": { stdout: "" },
      "rev-list --count": { code: 128, stderr: "fatal: unknown revision" },
      log: { stdout: "" },
    });
    const am = createTaskAutoMerge({
      resolveTaskMerge: () => null,
      declaredDelivery: () => DECLARED,
      runGit: git.run,
    });
    const res = await am.tryMerge("t1", "x", { branch: DECLARED.branch, commit: null });
    expect(res.status).toBe("skipped");
    if (res.status === "skipped") expect(res.code).toBe("branch-missing");
  });

  test("ramo potato e commit NON su main: resta un land fallito", async () => {
    // Il controllo del test qui sopra: la prova per commit non deve diventare
    // «chiudi comunque». Se il contenuto non e' su main, il lavoro e' davvero
    // fuori e la card deve tornare indietro.
    const git = fakeGit({
      "symbolic-ref --short": { stdout: "main\n" },
      "status --porcelain": { stdout: "" },
      "rev-list --count": { code: 128, stderr: "fatal: unknown revision" },
      "merge-base --is-ancestor": { code: 1, stdout: "" },
    });
    const am = createTaskAutoMerge({
      resolveTaskMerge: () => null,
      declaredDelivery: () => DECLARED,
      runGit: git.run,
    });
    const res = await am.tryMerge("t1", "x", { branch: DECLARED.branch, commit: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef" });
    expect(res.status).toBe("skipped");
    if (res.status === "skipped") expect(res.code).toBe("branch-missing");
  });

  test("niente agente e niente ramo → resta «no-branch», e il messaggio non parla più di worktree inesistenti", async () => {
    const git = fakeGit({});
    const am = createTaskAutoMerge({
      resolveTaskMerge: () => null,
      declaredDelivery: () => ({ repoPath: "/repo", branch: null }),
      runGit: git.run,
    });
    const res = await am.tryMerge("t1", "x");
    expect(res.status).toBe("skipped");
    if (res.status === "skipped") {
      expect(res.code).toBe("no-branch");
      expect(landFallout(res.code).status).toBe(null);
    }
    expect(git.calls.length).toBe(0);
  });
});
