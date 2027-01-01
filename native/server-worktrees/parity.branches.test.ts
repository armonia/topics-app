/**
 * @covers RUSTSRV-05
 * Branches: Rust on repositories made here, held to what Bun answered on the same
 * ones (`parity.branches.cases.json`). Fixed dates, so the same commit ids; for the
 * calls that write, what is left behind is compared too.
 *
 * `cargo test` runs it with its own driver (`tests/branches.rs`).
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test as bunTest } from "bun:test";
import { recordedCases } from "../recorded";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { squashRepo, type SquashedPr, type SquashRepo } from "./merged-pr.harness";
import { startDriver } from "./driver";

// Local "network" calls: the queue would only space them by a second each.
process.env.TOPICS_GITHUB_RATE = "10000";
process.env.TOPICS_GITHUB_BURST = "10000";

const cases = recordedCases(import.meta.path);
let current = "";
const test = Object.assign(
  (name: string, fn: () => unknown, timeout?: number) => bunTest(name, () => { current = name; return fn() as Promise<void>; }, timeout),
  { skipIf: (no: boolean) => (name: string, fn: () => unknown, timeout?: number) => bunTest.skipIf(no)(name, () => { current = name; return fn() as Promise<void>; }, timeout) },
);
/** What Bun answered at this point of the test (`key` names it where the order is not fixed). */
function said<T = any>(key = current): T {
  return cases.take<T>(key);
}

const SLOW = 300_000;
/** The subject of the commit that saves what a pruned worktree left (Bun's `worktree-residue.ts`). */
const RESIDUE_SUBJECT = "Residuo non committato, messo al sicuro dalla potatura"; // allow-italian: the commit subject
// `bun test` sets TZ=Etc/UTC, which the C library of Windows reads as another zone.
const start = () => startDriver({ ...process.env, TZ: "UTC0" });
let driver = start();
const roots: string[] = [];
afterAll(() => {
  driver.stop();
  for (const root of roots) discard(root);
});

/** Windows keeps a closed database busy for a while: what stays is in a temporary folder. */
function discard(root: string) {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch {}
}

let clock = Date.parse("2026-01-01T00:00:00Z") / 1000;
function sh(cwd: string, ...args: string[]): string {
  const env = { ...process.env, GIT_AUTHOR_DATE: `${clock} +0000`, GIT_COMMITTER_DATE: `${clock} +0000` };
  return execFileSync("git", args, { cwd, encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function commit(dir: string, file: string, content = `${file}\n`, message = file): string {
  clock += 60;
  writeFileSync(join(dir, file), content);
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", message);
  return sh(dir, "rev-parse", "HEAD");
}

function configure(dir: string) {
  for (const [key, value] of [["user.name", "t"], ["user.email", "t@localhost"], ["core.autocrlf", "false"], ["commit.gpgsign", "false"]])
    sh(dir, "config", key!, value!);
}

interface World { root: string; origin: string; work: string; node: string }

function under(root: string): World {
  return { root, origin: join(root, "origin.git"), work: join(root, "work"), node: join(root, "node") };
}

function newRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-br-")));
  roots.push(root);
  return root;
}

let template: World | undefined;

/** A bare origin, the board's clone and a node's. Made once, then copied: a process is dear on Windows. */
function world(): World {
  template ??= firstWorld();
  clock = Date.parse("2026-01-01T01:00:00Z") / 1000;
  const root = newRoot();
  cpSync(template.root, root, { recursive: true });
  return under(root);
}

function firstWorld(): World {
  const w = under(newRoot());
  sh(w.root, "init", "-q", "--template=", "--bare", "-b", "main", "origin.git");
  const clone = (dir: string) => {
    sh(w.root, "clone", "-q", "--template=", "origin.git", dir);
    configure(join(w.root, dir));
    // Relative, so that a copy talks to its own origin.
    sh(join(w.root, dir), "remote", "set-url", "origin", "../origin.git");
  };
  clone("work");
  sh(w.work, "checkout", "-q", "-B", "main");
  commit(w.work, "a.txt", "one\ntwo\nthree\n");
  commit(w.work, "package.json", "{}\n");
  sh(w.work, "push", "-q", "origin", "main");
  sh(w.work, "remote", "set-head", "origin", "main");
  clone("node");
  return w;
}

function branch(dir: string, name: string, change: () => void, from = "main") {
  sh(dir, "checkout", "-q", "-b", name, from);
  change();
  sh(dir, "checkout", "-q", "main");
}

const refs = (dir: string) => sh(dir, "for-each-ref", "--format=%(refname) %(objectname)");
const heads = (dir: string) => sh(dir, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");

/** As it travels: `undefined` is `null` or absent, and the two worlds have one name. */
function shape(value: unknown, w?: World): unknown {
  let text = JSON.stringify(value ?? null);
  if (w) for (const root of [w.root, w.root.replaceAll("\\", "\\\\"), w.root.replaceAll("\\", "/")]) text = text.replaceAll(root, "ROOT");
  return JSON.parse(text);
}

/** `shape`, with every folder made so far under one name. */
const unrooted = (value: unknown) => roots.reduce((out, root) => shape(out, under(root)), shape(value));
async function same(fn: string, args: object) {
  const rust = await driver.call(fn, args);
  expect({ fn, args, answer: unrooted(rust) }).toEqual({ fn, args, answer: said() } as any);
}

/** One branch per shape of the question "is it on main?". */
function shapes(): World {
  const w = world();
  const d = w.work;
  branch(d, "topics/empty", () => {});
  branch(d, "topics/own", () => { commit(d, "own1.txt"); commit(d, "own2.txt"); });
  branch(d, "topics/stacked", () => commit(d, "stacked.txt"), "topics/own");
  branch(d, "topics/integrazione-1", () => commit(d, "integration.txt"));
  branch(d, "topics/noise", () => commit(d, "package.json", '{"version":"2"}\n'));
  branch(d, "topics/accents", () => commit(d, "così è.txt"));
  branch(d, "topics/residue", () => { commit(d, "real.txt"); commit(d, "left.txt", "x", `${RESIDUE_SUBJECT}\n\nbody`); });
  branch(d, "topics/edits", () => commit(d, "a.txt", "one\nTWO\nthree\nfour\n"));
  branch(d, "topics/merged", () => commit(d, "merged.txt"));
  branch(d, "topics/squashed", () => { commit(d, "sq1.txt"); commit(d, "sq2.txt"); });
  branch(d, "topics/twin", () => commit(d, "twin.txt"));
  branch(d, "topics/undone", () => commit(d, "undone.txt"));
  branch(d, "topics/built-on", () => commit(d, "built.txt", "first\n"));
  sh(d, "checkout", "-q", "--orphan", "topics/orphan");
  commit(d, "orphan.txt");
  sh(d, "checkout", "-q", "main");

  clock += 60;
  sh(d, "merge", "-q", "--no-ff", "-m", "merge", "topics/merged");
  sh(d, "merge", "-q", "--squash", "topics/squashed");
  sh(d, "commit", "-qm", "squashed");
  sh(d, "cherry-pick", "topics/twin");
  sh(d, "merge", "-q", "--no-ff", "-m", "merge undone", "topics/undone");
  sh(d, "revert", "--no-edit", "-m", "1", "HEAD");
  sh(d, "cherry-pick", "topics/built-on");
  sh(d, "push", "-q", "origin", "main");
  commit(d, "built.txt", "first\nsecond\n");
  branch(d, "topics/realigned", () => { commit(d, "re.txt"); clock += 60; sh(d, "merge", "-q", "--no-ff", "-m", "take main in", "main~2"); }, "topics/twin");
  sh(d, "checkout", "-q", "--detach");
  sh(d, "checkout", "-q", "main");
  return w;
}

/** Folders git has little or nothing to say about. */
function badFolders(w: World): string[] {
  const plain = join(w.root, "plain");
  const bare = join(w.root, "no-commits");
  mkdirSync(plain, { recursive: true });
  mkdirSync(bare, { recursive: true });
  if (!existsSync(join(bare, ".git"))) sh(bare, "init", "-q", "--template=", "-b", "trunk");
  return [join(w.root, "missing"), plain, bare];
}

describe("what is on main, and what is the branch's own", () => {
  // Made by the first test that runs: a filtered run must not pay for it.
  let made: { w: World; bad: string[]; repos: string[]; names: string[] } | undefined;
  const all = () => {
    if (made) return made;
    const w = shapes();
    const bad = badFolders(w);
    return (made = { w, bad, repos: [w.work, ...bad], names: [...heads(w.work), "nothing", ""] });
  };
  const mains = ["main", "origin/main", "nowhere"];

  test("the state of every branch against every main", async () => {
    const { w, bad, repos, names } = all();
    let cases = 0;
    for (const repoPath of repos) {
      for (const name of repoPath === w.work ? names : ["topics/own", ""]) {
        await same("branchExistsInRepo", { repoPath, branch: name });
        await same("resolveCommit", { repoPath, ref: name });
        for (const mainRef of name === "topics/own" ? mains : ["main"]) {
          const args = { repoPath, branch: name, mainRef };
          await same("branchStatusFromRepo", args);
          await same("countCommitsAhead", args);
          await same("branchContentIsOnMain", args);
          await same("commitIsIn", { ...args, commit: name });
          await same("commitIsAncestor", { ...args, commit: name });
          // What Bun read of the history first, and handed to the two questions below.
          const someHunkUndone = await said<unknown>();
          await same("branchContentWasOnMain", { ...args, someHunkUndone });
          const changeUndone = await said<unknown>();
          await same("commitStatusFromRepo", { ...args, commit: name, changeUndone });
          cases++;
        }
      }
    }
    expect(cases).toBeGreaterThan(20);
  }, SLOW);

  test("every answer the question has does come up", async () => {
    const { w, bad, repos, names } = all();
    const seen = new Set<string>();
    for (const name of [...names, "main", "main~1"]) seen.add(said());
    expect([...seen].sort()).toEqual(["empty", "gone", "merged", "reverted", "unmerged"]);
    const was = await said<boolean[]>();
    expect(new Set(was)).toEqual(new Set([true, false]));
  }, SLOW);

  test("own commits", async () => {
    const { w, bad, repos, names } = all();
    const variants: Array<Record<string, unknown>> = [{}, { others: [] }, { others: ["topics/own", "nothing"] }, { others: ["topics/own"] }, { ownRefs: ["topics/own"] }, { ownRefPrefixes: ["topics/", ""] }];
    for (const repoPath of repos) {
      await same("resolveMainRef", { repoPath });
      for (const name of repoPath === w.work ? ["topics/own", "topics/stacked", "topics/residue", "topics/empty", "nothing"] : ["topics/own"]) {
        for (const variant of repoPath === w.work ? variants : [{}, { others: ["x"] }]) {
          for (const mainRef of variant === variants[0] ? mains : ["main"]) {
            const opts = { ...variant, mainRef };
            const args = { repoPath, branch: name, ...opts };
            await same("listOwnCommits", args);
            await same("countOwnCommits", args);
            await same("otherLocalBranches", args);
            await same("splitAheadCommits", args);
            await same("deliveryPointer", args);
          }
        }
        for (const mainRef of mains) await same("worktreeDiffStat", { repoPath, branch: name, mainRef });
      }
      await same("worktreeDiffStat", { repoPath });
    }
    sh(w.work, "checkout", "-q", "topics/own");
    await same("worktreeDiffStat", { repoPath: w.work });
    sh(w.work, "checkout", "-q", "topics/orphan");
    await same("worktreeDiffStat", { repoPath: w.work });
    sh(w.work, "checkout", "-q", "main");
  }, SLOW);

  test("the trunk, and the branches outside it", async () => {
    const { w, bad, repos, names } = all();
    for (const repoPath of repos) {
      await same("scanBranchesOutsideBase", { repoPath });
      await same("branchAheadOfMain", { repoPath });
    }
    for (const setup of [
      () => {},
      (d: string) => sh(d, "config", "topics.publishMain", "no"),
      (d: string) => sh(d, "config", "topics.publishMain", "nonsense"),
      (d: string) => { sh(d, "config", "topics.mainBranch", "trunk"); },
      (d: string) => sh(d, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop"),
      (d: string) => sh(d, "remote", "remove", "origin"),
    ]) {
      const { work } = world();
      setup(work);
      await same("integrationBranch", { repoPath: work });
      await same("integrationBranch", { repoPath: work });
      await same("publishedMainRef", { repoPath: work });
      await same("publishMainDisabled", { repoPath: work });
    }
    for (const repoPath of bad) await same("publishedMainRef", { repoPath });
  }, SLOW);

  // The wrapper is a shell script: Windows would not start it.
  test.skipIf(process.platform === "win32")("the branches outside the trunk are counted by one git, or by an old one", async () => {
    const { work, root } = shapes();
    // A name shared with a tag or a remote: git prints it longer, and both sides must print the same.
    sh(work, "tag", "topics/own", "main");
    sh(work, "update-ref", "refs/remotes/topics/edits", "main");
    const expected = sh(work, "for-each-ref", "--format=%(refname:short)", "--no-merged=main", "refs/heads").split("\n")
      .map((name) => ({ name, ahead: Number(sh(work, "rev-list", "--count", `main..${name}`)) }));
    expect(expected.map((b) => b.name)).toContain("heads/topics/own");

    const bin = join(root, "bin");
    const log = join(root, "git.log");
    mkdirSync(bin);
    const wrapper = (refusal: string) => {
      writeFileSync(join(bin, "git"), `#!/bin/sh\necho "$*" >> '${log}'\n${refusal}\nexec '${Bun.which("git")}' "$@"\n`);
      chmodSync(join(bin, "git"), 0o755);
    };
    const old = `case "$*" in *ahead-behind*) echo 'fatal: unknown field name: ahead-behind:main' >&2; exit 128;; esac`;
    const rust = startDriver({ ...process.env, TZ: "UTC0", PATH: `${bin}${delimiter}${process.env.PATH}` });
    try {
      for (const [refusal, counters] of [["", 0], [old, expected.length]] as const) {
        wrapper(refusal);
        const scans: Array<() => Promise<unknown>> = [() => rust.call("scanBranchesOutsideBase", { repoPath: work })];
        for (const scan of scans) {
          writeFileSync(log, "");
          expect(shape(await scan())).toEqual({ kind: "ok", base: "main", branches: expected });
          const ran = readFileSync(log, "utf8");
          expect(ran.match(/for-each-ref/g)).toHaveLength(counters ? 2 : 1);
          expect(ran.match(/rev-list --count/g) ?? []).toHaveLength(counters);
        }
      }
    } finally {
      rust.stop();
    }
  }, SLOW);
});

describe("a checkout and the branches it visited", () => {
  test("stray branches and live checkouts", async () => {
    const w = world();
    const wt = join(w.root, "wt");
    sh(w.work, "worktree", "add", "-q", "-b", "topics/card", wt);
    const check = async () => {
      await same("strayBranches", { repoPath: wt, branch: "topics/card" });
      await same("strayBranches", { repoPath: wt, branch: "nothing" });
      await same("branchAheadOfMain", { repoPath: wt });
      await same("probeLiveWorktreeAt", { repoPath: wt });
    };
    await check();
    sh(wt, "checkout", "-q", "-b", "mine");
    commit(wt, "mine.txt");
    await check();
    writeFileSync(join(wt, "unsaved.txt"), "x");
    await check();
    sh(wt, "checkout", "-q", "topics/card");
    sh(wt, "branch", "-q", "gone", "mine");
    await check();
    expect(await driver.call<any>("strayBranches", { repoPath: wt, branch: "topics/card" })).toEqual([{ branch: "mine", ahead: 1 }]);
    sh(wt, "checkout", "-q", "--detach");
    await check();
    rmSync(join(w.work, ".git/worktrees/wt"), { recursive: true });
    await check();
    rmSync(join(wt, ".git"));
    await check();
    const inside = join(w.work, "inside");
    mkdirSync(inside);
    for (const repoPath of [inside, ...badFolders(w)]) await same("probeLiveWorktreeAt", { repoPath });
  }, SLOW);
});

describe("text rules", () => {
  test("names, paths and refusals", async () => {
    for (const name of ["a", "topics/x", "-a", "a..b", "a/", "a.lock", "", ".a", "/a", "é", "a b", "a".repeat(200), "a".repeat(201), "a\n"])
      await same("isPlainBranchName", { branch: name });
    for (const [deliveryBranch, priorBranch] of [[null, null], [" ", "b"], ["a ", "b"], ["x", "b"], ["x", "x"]] as const)
      await same("carriedBranch", { deliveryBranch, priorBranch, skip: ["x"] });
    await same("carriedRef", { branch: "topics/x" });
    await same("archiveTagFor", { branch: "topics/x/y" });
    const guard = "[push-guard] Push fermato: due cose\n\n  a.ts:1 x\n\tb.ts:2 y\n  Il push e' fermo finché\n  c.ts\nfine\n";
    const outputs = [
      "", "\n \n", guard, `rumore\n${guard}error: failed to push some refs to 'x'`, "  ✗ il ramo PUBBLICHEREBBE roba\n  1. scegli\n",
      "✗ non ha potuto misurare\r\n  riga\r\nfuori", "To x\nhint: a\nerror: failed to push some refs", "To x\n ! [rejected] a -> a (fetch first)\nhint: b", "x".repeat(300), `${guard.split("\n")[0]}\n${"  riga lunga\n".repeat(300)}`,
    ];
    for (const output of outputs) {
      await same("pushGuardFindings", { output });
      await same("pushRefusalReason", { output, code: 7 });
    }
    const paths = [" a.ts ", "", "bun.lock", "x/Cargo.toml", "xCargo.toml", "public/a", "a/dist/b", "distance/b", "src/package.json", "package.json.ts", "è.ts"];
    await same("filterUniqueSourceFiles", { paths });
    const named = ["M\ta.ts\nA\tb.ts\n\nnothing\n", "A\ta.ts\nM\tb.ts\nR100\tc\td\n\tx\nA\t\n"];
    await same("mergeNameStatus", { outputs: named });
    const subjects = "checkout: moving from main to topics/a\ncommit: x\ncheckout: moving from topics/a to 1..2\ncheckout: moving from a to main\r\ncheckout: moving from a b to c\n";
    await same("branchesFromReflog", { subjects });
    const stray = [{ branch: "a", ahead: 1 }, { branch: "b", ahead: 2 }];
    await same("strayBranchesReason", { branch: "topics/x", stray });
    await same("nodeCheckRoot", { root: "r" });
  });

  test("inventory", async () => {
    const branches = ["a", "b", "c", "d"].map((name, ahead) => ({ name, ahead }));
    const task = (taskId: string, taskStatus: string, deliveryBranch: string | null, worktreeBranch?: string) => ({ taskId, taskText: taskId, taskStatus, deliveryBranch, worktreeBranch });
    const tasks = [task("1", "done", "a", "b"), task("2", "todo", "", "a"), task("3", "todo", "b"), task("4", "review", "b"), task("", "todo", "c")];
    await same("buildBranchInventory", { branches, tasks });
  });
});

/** Runs a writing call on two equal worlds; the answers and what is left must agree. */
async function twice(setup: (w: World) => void, fn: string, args: (w: World) => object, left: (w: World) => unknown = (w) => [refs(w.origin), refs(w.work)]) {
  // Bun did the same on a twin of this world.
  const prepared = () => {
    const w = world();
    clock = Date.parse("2026-01-02T00:00:00Z") / 1000;
    setup(w);
    return w;
  };
  const r = prepared();
  const twin = await said<{ before: unknown; answer: unknown; after: unknown }>();
  expect(shape(left(r), r)).toEqual(twin.before as never);
  expect(shape(await driver.call(fn, args(r)), r)).toEqual(twin.answer as never);
  expect(shape(left(r), r)).toEqual(twin.after as never);
  discard(r.root);
  return twin.answer as any;
}

const pushed = (w: World, name = "topics/card") => branch(w.work, name, () => { commit(w.work, `${name.replaceAll("/", "-")}.txt`); sh(w.work, "push", "-q", "origin", name); });

describe("origin: pushes", () => {
  const moveOrigin = (w: World, name = "topics/card") => {
    sh(w.node, "fetch", "-q");
    sh(w.node, "checkout", "-q", name);
    commit(w.node, "theirs.txt");
    sh(w.node, "push", "-q", "origin", name);
  };
  const hook = (w: World, body: string) => {
    const file = join(w.work, ".git/hooks/pre-push");
    mkdirSync(join(w.work, ".git/hooks"), { recursive: true });
    writeFileSync(file, `#!/bin/sh\n${body}\nexit 1\n`);
    chmodSync(file, 0o755);
  };
  const rebased = (name: string) => (w: World) => {
    pushed(w, name);
    commit(w.work, "moved.txt");
    sh(w.work, "rebase", "-q", "main", name);
    sh(w.work, "checkout", "-q", "main");
  };
  const cases: Record<string, [ok: boolean, setup: (w: World) => void, name?: string]> = {
    "only here": [true, (w) => branch(w.work, "topics/card", () => commit(w.work, "x.txt"))],
    "the same on both sides": [true, (w) => pushed(w)],
    "ahead of origin": [true, (w) => { pushed(w); sh(w.work, "checkout", "-q", "topics/card"); commit(w.work, "more.txt"); }],
    "behind origin": [true, (w) => { pushed(w); moveOrigin(w); }],
    diverged: [false, (w) => { pushed(w); moveOrigin(w); sh(w.work, "checkout", "-q", "topics/card"); commit(w.work, "mine.txt"); }],
    rebased: [true, rebased("topics/card")],
    "rebased, not a card's branch": [false, rebased("feature"), "feature"],
    "only on origin": [true, (w) => { pushed(w); sh(w.work, "branch", "-q", "-D", "topics/card"); }],
    nowhere: [false, () => {}],
    "not a name": [false, () => {}, "--force"],
    "no origin": [false, (w) => { branch(w.work, "topics/card", () => commit(w.work, "x.txt")); sh(w.work, "remote", "remove", "origin"); }],
  };
  for (const [title, [ok, setup, name = "topics/card"]] of Object.entries(cases))
    test(`ensure: ${title}`, async () => {
      const answer = await twice(setup, "ensureBranchOnOrigin", (w) => ({ repoPath: w.work, branch: name }));
      expect(answer.ok).toBe(ok);
    }, SLOW);

  test("ensure: refused by the push guard", async () => {
    // The preload of the tests points every hook at nowhere: here one has to run.
    const key = Object.keys(process.env).find((k) => k.startsWith("GIT_CONFIG_KEY_") && process.env[k] === "core.hooksPath");
    const name = key?.replace("KEY", "VALUE");
    const before = name && process.env[name];
    if (name) process.env[name] = ".git/hooks";
    const outer = driver;
    driver = start();
    try {
      const setup = (w: World) => { branch(w.work, "topics/card", () => commit(w.work, "x.txt")); hook(w, "echo '[push-guard] push fermato' >&2; echo '  x.txt:1' >&2"); };
      const answer = await twice(setup, "ensureBranchOnOrigin", (w) => ({ repoPath: w.work, branch: "topics/card" }));
      expect(answer).toMatchObject({ ok: false, guard: "[push-guard] push fermato\nx.txt:1" });
    } finally {
      driver.stop();
      driver = outer;
      if (name) process.env[name] = before;
    }
  }, SLOW);

  test("ensure: no checkout", () => same("ensureBranchOnOrigin", { repoPath: null, branch: "a" }));

});

describe("origin: bundles", () => {
  const bundles: Record<string, (w: World) => void> = {
    local: (w) => { pushed(w); },
    "already in main": (w) => { pushed(w); sh(w.work, "merge", "-q", "topics/card"); sh(w.work, "push", "-q", "origin", "main"); },
    "only on origin": (w) => { pushed(w); sh(w.work, "branch", "-q", "-D", "topics/card"); },
    "no origin head": (w) => { pushed(w); sh(w.work, "remote", "set-head", "origin", "-d"); },
    nowhere: () => {},
  };
  for (const [title, setup] of Object.entries(bundles))
    for (const reach of title === "local" ? ([0, 1, 50, "whole"] as const) : ([0, 1] as const))
      test(`bundle: ${title}, reach ${reach}`, async () => {
        const file = (w: World) => join(w.root, "out.bundle");
        const header = (w: World) => (existsSync(file(w)) ? readFileSync(file(w)).toString("latin1").split("\n\n")[0] : null);
        const left = (w: World) => [refs(w.work), header(w)];
        const made = await twice(setup, "bundleBranchForNode", (w) => ({ repoPath: w.work, branch: "topics/card", reach, file: file(w) }), left);
        expect(made).toBe(title !== "nowhere");
      }, SLOW);

  const carried: Record<string, [ok: boolean, setup: (w: World) => void, extra?: object]> = {
    good: [true, (w) => { pushed(w); sh(w.work, "bundle", "create", "../in.bundle", "topics/card", "--not", "main"); }],
    "from another name": [true, (w) => { pushed(w); sh(w.work, "bundle", "create", "../in.bundle", "topics/card"); }, { branch: "topics/here", sourceBranch: "topics/card" }],
    "another branch inside": [false, (w) => { pushed(w, "other"); sh(w.work, "bundle", "create", "../in.bundle", "other"); }],
    "behind, origin has the rest": [true, (w) => { commit(w.work, "new.txt"); sh(w.work, "push", "-q", "origin", "main"); pushed(w); sh(w.work, "bundle", "create", "../in.bundle", "topics/card", "--not", "main"); }],
    "missing for everybody": [false, (w) => { commit(w.work, "new.txt"); branch(w.work, "topics/card", () => commit(w.work, "x.txt")); sh(w.work, "bundle", "create", "../in.bundle", "topics/card", "--not", "main"); }],
    garbage: [false, (w) => writeFileSync(join(w.root, "in.bundle"), "not a bundle")],
    "not a name": [false, (w) => writeFileSync(join(w.root, "in.bundle"), ""), { branch: "-x" }],
  };
  for (const [title, [ok, setup, extra]] of Object.entries(carried))
    test(`carried: ${title}`, async () => {
      const args = { branch: "topics/card", sourceBranch: undefined as string | undefined, ...extra };
      // The reason ends with git's own words, cut at 120 characters from the end: where the
      // cut falls before the temporary file hangs on the length of its name, so it is read from there.
      const scrub = (answer: any) => {
        const reason = answer.reason?.replace(/\S*topics-carry-\S*/g, "FILE");
        const from = reason?.indexOf("FILE") ?? -1;
        return { ...answer, ...(reason ? { reason: (from < 0 ? reason : `${reason.split(":")[0]}: ${reason.slice(from)}`).slice(0, 40) } : {}) };
      };
      const prepared = () => {
        const w = world();
        clock = 1_770_000_000;
        setup(w);
        return w;
      };
      const r = prepared();
      const bun = await said<{ answer: any; refs: string }>();
      const expected = bun.answer;
      expect(scrub(await driver.call("plantCarriedBranch", { repoPath: r.node, file: join(r.root, "in.bundle"), ...args }))).toEqual(expected);
      expect(refs(r.node)).toBe(bun.refs);
      expect(expected.ok).toBe(ok);
    }, SLOW);

});

describe("origin: bases", () => {
  const unrelated = (w: World) => {
    sh(w.node, "checkout", "-q", "--orphan", "fresh");
    commit(w.node, "fresh.txt");
    sh(w.node, "push", "-q", "-f", "origin", "fresh:main");
  };
  const bases: Record<string, (w: World) => void> = {
    fresh: (w) => { sh(w.node, "checkout", "-q", "main"); commit(w.node, "new.txt"); sh(w.node, "push", "-q", "origin", "main"); },
    "local lands not published": (w) => commit(w.work, "land.txt"),
    "origin unreachable": (w) => sh(w.work, "remote", "set-url", "origin", join(w.root, "nowhere.git")),
    "no origin": (w) => sh(w.work, "remote", "remove", "origin"),
    "a mirror with another history": unrelated,
  };
  for (const [title, setup] of Object.entries(bases))
    test(`base: ${title}`, async () => {
      for (const publishedOnly of [false, true]) {
        await twice(setup, "resolveWorktreeBaseRef", (w) => ({ repoPath: w.work, publishedOnly }));
      }
      await twice(setup, "resolveWorktreeBaseRef", (w) => ({ repoPath: w.work, mainRef: "nothing" }));
      await twice(setup, "resolveLandingBase", (w) => ({ repoPath: w.work, branch: "main" }));
    }, SLOW);

  test("base: the fetch alone", () => twice(bases.fresh!, "fetchRemoteBase", (w) => ({ repoPath: w.work, branch: "main" })), SLOW);

  test("base: no repository", () => same("resolveWorktreeBaseRef", { repoPath: null }));
});

describe("the delivery of a node", () => {
  const MAIN = (w: World) => sh(w.node, "rev-parse", "origin/main");
  const deliver = (w: World, not = "origin/main") => {
    sh(w.node, "checkout", "-q", "-B", "topics/card", "origin/main");
    commit(w.node, "one.txt");
    commit(w.node, "two.txt");
    sh(w.node, "bundle", "create", "../in.bundle", "topics/card", "--not", not);
  };
  const local = (w: World, ...files: string[]) => branch(w.work, "topics/card", () => files.forEach((f) => commit(w.work, f)));
  const cases: Record<string, { planted: boolean; setup: (w: World) => void; base?: (w: World) => string | null; branch?: string; repo?: null }> = {
    "a new branch": { planted: true, setup: (w) => deliver(w) },
    "nothing to send": { planted: true, setup: () => {} },
    "nothing to send, branch here": { planted: true, setup: (w) => local(w, "x.txt") },
    "nothing to send, a folder in the way": { planted: false, setup: (w) => { sh(w.work, "branch", "topics/card/deeper"); } },
    "over an older copy": { planted: true, setup: (w) => { deliver(w); sh(w.work, "branch", "topics/card"); } },
    "over work of its own": { planted: false, setup: (w) => { deliver(w); local(w, "mine.txt"); } },
    "over a realignment": { planted: true, setup: (w) => {
      deliver(w);
      sh(w.work, "fetch", "-q", "../node", "topics/card:topics/card");
      commit(w.work, "new.txt");
      sh(w.work, "push", "-q", "origin", "main");
      sh(w.work, "checkout", "-q", "topics/card");
      sh(w.work, "merge", "-q", "--no-ff", "-m", "realign", "main");
      sh(w.work, "checkout", "-q", "main");
    } },
    "checked out and clean": { planted: true, setup: (w) => { deliver(w); sh(w.work, "worktree", "add", "-q", "-b", "topics/card", "../wt"); } },
    "checked out and dirty": { planted: false, setup: (w) => { deliver(w); sh(w.work, "worktree", "add", "-q", "-b", "topics/card", "../wt"); writeFileSync(join(w.root, "wt/x"), "x"); } },
    "another branch inside": { planted: false, setup: (w) => { deliver(w); sh(w.node, "bundle", "create", "../in.bundle", "main"); } },
    garbage: { planted: false, setup: (w) => writeFileSync(join(w.root, "in.bundle"), "junk") },
    "base only on origin": { planted: true, setup: (w) => { sh(w.node, "checkout", "-q", "main"); commit(w.node, "new.txt"); sh(w.node, "push", "-q", "origin", "main"); deliver(w); } },
    "base nowhere": { planted: false, setup: (w) => deliver(w), base: () => "1".repeat(40) },
    "no base": { planted: false, setup: (w) => deliver(w), base: () => null },
    "base that is no sha": { planted: false, setup: (w) => deliver(w), base: () => "--all" },
    "not a name": { planted: false, setup: (w) => deliver(w), branch: "a..b" },
    "no checkout": { planted: false, setup: (w) => deliver(w), repo: null },
  };
  for (const [title, c] of Object.entries(cases))
    test(title, async () => {
      const file = (w: World) => join(w.root, "in.bundle");
      const base = c.base ?? MAIN;
      const name = c.branch ?? "topics/card";
      const repoOf = (w: World) => (c.repo === null ? null : w.work);
      const left = (w: World) => [refs(w.work), existsSync(join(w.root, "wt")) && sh(join(w.root, "wt"), "status", "--porcelain", "--branch")];
      const done = await twice(c.setup, "plantBranch", (w) => ({ repoPath: repoOf(w), branch: name, baseSha: base(w), file: file(w) }), left);
      expect(done.planted).toBe(c.planted);
    }, SLOW);

  test("where origin is", async () => {
    const w = world();
    for (const repoPath of [w.work, ...badFolders(w)]) await same("originUrlOf", { repoPath });
  }, SLOW);

});

describe("the merged pull request of a branch", () => {
  const revert = (fx: SquashRepo, pr: SquashedPr) => { fx.git("revert", "--no-commit", "-X", "theirs", pr.mergeCommit); fx.git("commit", "-qm", "revert"); };
  const takeMain = (fx: SquashRepo, pr: SquashedPr) => { fx.git("checkout", "-q", pr.branch); fx.git("merge", "-q", "-X", "theirs", "-m", "take main", "main"); fx.git("checkout", "-q", "main"); };
  const cases: Array<[string, string, (fx: SquashRepo) => SquashedPr]> = [
    ["squashed, main moved on", "on-main", (fx) => fx.squashedBranch()],
    ["a file edited after the merge", "differs", (fx) => { const pr = fx.squashedBranch(); fx.commitOn(pr.branch, "b.txt", "later\n"); return pr; }],
    ["a change taken back after the merge", "differs", (fx) => { const pr = fx.squashedBranch(); fx.commitOn(pr.branch, "a.txt", "one\n"); return pr; }],
    ["main edited other lines before", "on-main", (fx) => fx.squashedOverMovedMain()],
    ["main renamed the file", "on-main", (fx) => fx.squashedOverRename("old.txt", "new.txt", "old.txt")],
    ["work added to a renamed file", "differs", (fx) => { const pr = fx.squashedOverRename("old.txt", "new.txt", "old.txt"); fx.commitOn(pr.branch, "old.txt", "1\n2\n3\nadded\n5\n6\n7\nfrom the card\n"); return pr; }],
    ["a file added to a moved folder", "differs", (fx) => { const pr = fx.squashedOverRename("lib", "core", "lib/shared.txt"); fx.commitOn(pr.branch, "lib/late.txt", "added\n"); return pr; }],
    ["the branch is behind the merged head", "on-main", (fx) => { const pr = fx.squashedOverRename("old.txt", "new.txt", "old.txt"); fx.git("update-ref", `refs/heads/${pr.branch}`, `${pr.tip}^`, pr.tip); return pr; }],
    ["the merge was reverted", "differs", (fx) => { const pr = fx.squashedBranch(); revert(fx, pr); return pr; }],
    ["took main, then the revert", "differs", (fx) => { const pr = fx.squashedBranch(); takeMain(fx, pr); revert(fx, pr); return pr; }],
    ["the revert, then took main", "differs", (fx) => { const pr = fx.squashedBranch(); revert(fx, pr); takeMain(fx, pr); return pr; }],
    ["took main, nothing of its own", "on-main", (fx) => { const pr = fx.squashedBranch(); takeMain(fx, pr); return pr; }],
    ["took main, then committed", "differs", (fx) => { const pr = fx.squashedBranch(); takeMain(fx, pr); for (let i = 0; i < 12; i++) fx.commitOn(pr.branch, `late è ${i}.txt`, "late\n"); return pr; }],
    ["a merge commit nobody has", "unknown", (fx) => ({ ...fx.squashedBranch(), mergeCommit: "1".repeat(40) })],
  ];
  for (const [name, state, make] of cases) test(name, async () => {
    const fx = squashRepo();
    roots.push(fx.dir);
    const pr = make(fx);
    fx.git("config", "commit.gpgsign", "false");
    mkdirSync(join(fx.repo, "app"));
    const merged = { number: 5063, state: "MERGED" as const, mergeCommit: pr.mergeCommit, headRefOid: pr.tip, armed: false, dequeued: false, intoDefault: true };
    const later = { ...merged, number: 5070, mergeCommit: fx.git("rev-list", "--max-parents=0", "main") };
    // Also from a subfolder: git reads a pathspec from where it runs.
    for (const repoPath of [fx.repo, join(fx.repo, "app")])
      for (const pulls of [[merged], [{ ...merged, headRefOid: null }], [later, merged], [{ ...merged, intoDefault: false }], []]) {
        await same("checkMergedPr", { repoPath, branch: pr.branch, pulls });
      }
  }, SLOW);

  test("the bulk listing", async () => {
    const row = (n: number, updated: string, over: Partial<Record<"merged" | "branch" | "repo" | "base" | "head", string>> = {}) =>
      [n, updated, over.merged ?? "2026-01-01T00:00:00Z", `merge${n}`, over.branch ?? `topics/b${n}`, over.head ?? `head${n}`, over.repo ?? "o/r", over.base ?? "main", "main"].join("\t");
    const old = Array.from({ length: 100 }, (_, i) => row(200 + i, "2026-02-01T00:00:00Z"));
    const JAN = "2026-01-01T00:00:00Z";
    const tail = [row(1, JAN, { branch: "topics/twice" }), row(2, JAN, { branch: "topics/twice", head: "" }), row(3, JAN, { merged: "" }), row(4, JAN, { repo: "fork/r" }), row(5, JAN, { base: "other" })];
    const reads: Array<string[][] | null> = [
      null, [old, tail], [[row(900, "2026-03-01T00:00:00Z"), ...old.slice(0, 99)], tail], [[row(901, "2026-04-01T00:00:00Z"), ...old.slice(0, 99)], tail], null, [["1\t2"]], [[]],
    ];
    await same("mergedPrIndex", { reads });
  }, SLOW);
});

describe("throwaway checkouts", () => {
  test("opened, kept warm and swept", async () => {
    const setup = (w: World) => { pushed(w); sh(w.work, "checkout", "-q", "topics/card"); commit(w.work, "later.txt"); sh(w.work, "checkout", "-q", "main"); };
    for (const maxIdle of [0, 1])
      for (const refsWanted of [["topics/card~1", "main", "main~1"], ["1".repeat(40), "main"]]) {
        const commits = (w: World) => refsWanted.map((r) => (/^1+$/.test(r) ? r : sh(w.work, "rev-parse", r)));
        const left = (w: World) => [refs(w.work), sh(w.work, "worktree", "list").split("\n").length];
        const done = await twice(setup, "nodeCheckouts", (w) => ({ root: join(w.root, "checks"), repoPath: w.work, branch: "topics/card", commits: commits(w), maxIdle }), left);
        expect(done.sweptLater).toBe(maxIdle);
      }
  }, SLOW);
});

describe("the board's database", () => {
  const TASKS = "id, status, archived, landing_state, claude_task_id, base_branch, delivery_branch, prior_branch, past_delivery_branches, delivery_commit, prior_commit, land_intent_commit, completed_at, updated_at";
  function board(w: World, cards: Array<Record<string, unknown>>, attempts: Array<[string, string | null]> = []): string {
    const path = join(w.root, "board.db");
    const db = new Database(path);
    db.run(`CREATE TABLE tasks (${TASKS})`);
    db.run("CREATE TABLE task_attempts (task_id, branch)");
    cards.forEach((card, i) => {
      const row: Record<string, unknown> = { id: String(i), status: "done", archived: 0, updated_at: "2026-06-01T00:00:00.000Z", ...card };
      db.query(`INSERT INTO tasks (${TASKS}) VALUES (${TASKS.replace(/\w+/g, "?")})`).run(...(TASKS.split(", ").map((c) => row[c] ?? null) as any[]));
    });
    for (const attempt of attempts) db.query("INSERT INTO task_attempts VALUES (?, ?)").run(...attempt);
    db.close();
    return path;
  }

  test("whose branch it is", async () => {
    const w = world();
    const sha = "a".repeat(40);
    const dbPath = board(w, [
      { delivery_branch: "done", prior_branch: "prior", past_delivery_branches: "past1 past2\npast3" },
      { delivery_branch: "archived", status: "todo", archived: 1 },
      { delivery_branch: "open", status: "review" },
      { delivery_branch: "shared" }, { delivery_branch: "shared", status: "todo" }, { delivery_branch: "shared" },
      { delivery_branch: "unpushed", landing_state: "unpushed" }, { delivery_branch: "landed", landing_state: "landed" },
      { delivery_branch: "mirror", claude_task_id: "node-run:1" }, { delivery_branch: "based", base_branch: "from" },
      { delivery_branch: "recorded", prior_commit: sha, completed_at: "2020-01-01T00:00:00.000Z" },
      { delivery_branch: "local-time", completed_at: "2026-08-24 22:31:14" },
      { delivery_branch: "no-date", updated_at: null }, { delivery_branch: "bad-date", updated_at: "soon" },
      { delivery_branch: "no-status", status: null },
    ], [["0", "attempt"], ["2", "open-attempt"], ["0", null], ["missing", "orphan"]]);
    const branches = ["done", "prior", "past1", "past2", "past3", "archived", "open", "shared", "unpushed", "landed", "mirror", "based", "from", "recorded", "local-time", "no-date", "bad-date", "no-status", "attempt", "open-attempt", "orphan", "unknown"];
    const hour = 3_600_000;
    const edges = ["2026-06-01T00:00:00.000Z", "2026-08-24 22:31:14"].flatMap((t) => [Date.parse(t) + hour, Date.parse(t) + hour + 1]);
    for (const [tip, committedAt] of [[sha, null], ["b", null], ["b", 0], ...edges.map((at) => ["b", at])] as Array<[string, number | null]>)
      await same("readBranchLives", { dbPath, branches, sha: tip, committedAt });
    const missing: any = await driver.call("readBranchLives", { dbPath: join(w.root, "none.db"), branches });
    expect(missing.error).toBeString();
  }, SLOW);

  test("the branches of finished cards leave origin", async () => {
    const setup = (w: World) => {
      for (const name of ["topics/kept", "topics/in-main", "topics/open", "topics/unknown", "topics/reused", "topics/taken"]) pushed(w, name);
      sh(w.work, "merge", "-q", "--no-ff", "-m", "land", "topics/in-main");
      sh(w.work, "push", "-q", "origin", "main");
      sh(w.work, "tag", "archive/topics-taken", "main");
      // A tip this clone has never seen.
      sh(w.node, "checkout", "-q", "-b", "topics/elsewhere");
      commit(w.node, "elsewhere.txt");
      sh(w.node, "push", "-q", "origin", "topics/elsewhere");
      board(w, [
        ...["topics/kept", "topics/in-main", "topics/taken", "topics/elsewhere", "main"].map((delivery_branch) => ({ delivery_branch })),
        { delivery_branch: "topics/open", status: "review" },
        { delivery_branch: "topics/reused", completed_at: "2020-01-01T00:00:00.000Z" },
      ]);
    };
    const paths = (w: World) => [w.work, w.node, join(w.root, "missing"), w.origin];
    //bun>
    const done = await twice(setup, "sweepFinishedBranchesAcross", (w) => ({ repos: paths(w), dbPath: join(w.root, "board.db") }));
    expect(done[0].deleted.sort()).toEqual(["topics/elsewhere", "topics/in-main", "topics/kept", "topics/taken"]);
  }, SLOW);

  test("projects that are worktrees", async () => {
    const w = world();
    const wt = join(w.root, "wt");
    sh(w.work, "worktree", "add", "-q", "-b", "card", wt);
    for (const parent of [false, true]) {
      const dbPath = join(w.root, `projects-${parent}.db`);
      const db = new Database(dbPath);
      db.run(`CREATE TABLE projects (id TEXT, slug TEXT, path TEXT, archived INTEGER${parent ? ", parent_id TEXT" : ""})`);
      for (const [id, path, archived] of [["1", w.work, 0], ["2", wt, 0], ["3", wt, 1], ["4", join(w.root, "missing"), 0]] as const)
        db.query("INSERT INTO projects (id, slug, path, archived) VALUES (?, ?, ?, ?)").run(id, `slug-${id}`, path, archived);
      if (parent) db.run("UPDATE projects SET parent_id = '1' WHERE id = '2'");
      db.close();
      const rows = await said<any[]>();
      expect(unrooted(await driver.call("readProjectsForCheck", { dbPath }))).toEqual(rows);
      const checked = await said<{ said: string[]; code: number; inside: string[] }>();
      expect(checked.code).toBe(parent ? 0 : 1);
      expect(unrooted(await driver.call("runProjectsCheck", { dbPath, inside: checked.inside }))).toEqual({ said: checked.said, code: checked.code });
    }
  }, SLOW);
});
