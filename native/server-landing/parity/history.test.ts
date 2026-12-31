/**
 * The git history part of the land, Rust against Bun on the same repositories.
 * A function that writes runs on two copies of one repository, and the two are
 * compared afterwards.
 *
 *   cargo build --release --manifest-path native/server-landing/Cargo.toml
 *   bun test ./native/server-landing/parity/history.test.ts
 *
 * @covers RUSTSRV-01
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { branchInMain, commitInMain } from "../../../server/boot/released-delivery";
import { closeOtherRounds } from "../../../server/services/ci-supersede";
import { fakePort } from "../../../server/services/ci-evidence.testkit";
import { conflictRefusalForBranch } from "../../../server/services/delivery-conflict-gate";
import { deliveryRefName, keepDeliveryCommit, pruneDeliveryRefs } from "../../../server/services/delivery-ref-keep";
import { findOrResignViolations } from "../../../server/services/land-attribution-gate";
import { advanceLiveCheckout, photographWork, precheckLiveCheckout, pruneLandCarryRefs, restoreLiveFiles } from "../../../server/services/land-carry";
import { undoLandMerge } from "../../../server/services/land-merge-undo";
import { auditOneLanding, runLandingAudit, type AuditWiring } from "../../../server/services/landing-audit-pass";
import { listLandingAuditCandidates } from "../../../server/services/landing-candidates";
import { landingFiles, referencedByTheJudge } from "../../../server/services/landing-files";
import * as verdicts from "../../../scripts/lib/git/landing-verdict";
import { closeCardMergedOnGithub, mergedPrIsCards } from "../../../server/services/merged-pr-settle";
import { fetchMergedPullRequests, mergedPullRequestCarries } from "../../../server/services/merged-pr-proof";
import { defaultRunGit } from "../../../scripts/lib/git/own-commits";
import { projectIdForPath } from "../../../shared/board-base";
import { openDraftPullRequest, publishDeliveryBranch, resetPublishCachesForTests } from "../../../server/services/publish-delivery-branch";
import { squashLandedOnMain } from "../../../server/services/squash-landed";
import { contentProof } from "../../../server/services/task-landing-content-proof";
import { gitEnv } from "../../../tests/setup/bun-test-preload";
import { startDriver, type Answers } from "./history-driver";

const CASE_MS = 60_000;
let driver: ReturnType<typeof startDriver>;
const root = realpathSync(mkdtempSync(join(tmpdir(), "history-parity-")));
let serial = 0;

beforeAll(() => { driver = startDriver(); });
afterAll(() => { driver?.stop(); rmSync(root, { recursive: true, force: true }); });

function run(cwd: string, args: string[], env: Record<string, string> = {}): string {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe", env: gitEnv(env) });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
}
const git = (cwd: string, ...args: string[]) => run(cwd, args);
const write = (repo: string, file: string, text: string | Buffer) => {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), text);
};
function commit(repo: string, file: string, text: string | Buffer, message: string, when = "2026-07-01T10:00:00+02:00", env: Record<string, string> = {}): string {
  write(repo, file, text);
  git(repo, "add", "-A");
  run(repo, ["commit", "-q", "--allow-empty", "-m", message], { GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when, ...env });
  return git(repo, "rev-parse", "HEAD");
}
function newRepo(): string {
  const repo = join(root, `r${++serial}`);
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  for (const [k, v] of [["user.name", "T"], ["user.email", "t@example.com"], ["commit.gpgsign", "false"]]) git(repo, "config", k!, v!);
  commit(repo, "README.md", "base\n", "base");
  return repo;
}
const marks = (tag: string, count: number) =>
  Array.from({ length: count }, (_, i) => `export const ${tag}Line${i} = "a long line nobody else writes, number ${i}";\n`).join("");
/** Two copies of `repo`: one for Bun, one for Rust. */
function twins(repo: string): [string, string] {
  const pair = [`${repo}-bun`, `${repo}-rust`] as [string, string];
  for (const copy of pair) cpSync(repo, copy, { recursive: true, preserveTimestamps: true });
  return pair;
}
const plain = (value: unknown) => JSON.parse(JSON.stringify(value ?? null));
/** What git and the disk say of a repository. */
const snapshot = (repo: string, files: string[] = []) => ({
  head: git(repo, "rev-parse", "HEAD"),
  refs: git(repo, "for-each-ref", "--format=%(refname) %(objectname)"),
  status: git(repo, "status", "--porcelain"),
  staged: git(repo, "diff", "--cached"),
  files: files.map((f) => (existsSync(join(repo, f)) ? readFileSync(join(repo, f)).toString("hex") : null)),
});

describe("attribution gate", () => {
  const assistant = ["Cla", "ude"].join("");
  const robot = { GIT_AUTHOR_NAME: "Node", GIT_AUTHOR_EMAIL: ["noreply", "anthropic.com"].join("@") };
  const person = { GIT_AUTHOR_NAME: "P", GIT_AUTHOR_EMAIL: "p@example.com" };
  const cases: Record<string, Array<[string, Record<string, string>]>> = {
    "a clean branch": [["work", {}]],
    "a co-author trailer": [[`work\n\nCo-Authored-By: ${assistant} <a@example.com>`, {}]],
    "a footer": [[`work\n\ngenerated with [${assistant} Code]`, {}]],
    "a person": [["theirs", person]],
    "an assistant author, re-signed": [["one", {}], ["two\n\nbody è", robot], ["three", {}]],
    "an assistant author next to a person": [["one", robot], ["two", person]],
    "an assistant author with a trailer": [[`one\n\nCo-Authored-By: ${assistant} <a@example.com>`, robot]],
  };
  for (const [name, commits] of Object.entries(cases)) {
    test(name, async () => {
      const repo = newRepo();
      git(repo, "switch", "-qc", "topics/other");
      commit(repo, "shared", "s", "shared", undefined, person);
      git(repo, "switch", "-qc", "topics/x");
      commits.forEach(([message, env], i) => commit(repo, `f${i}`, `${i}`, message, `2026-07-0${i + 2}T10:00:00+02:00`, env));
      git(repo, "switch", "-q", "main");
      const [bun, rust] = twins(repo);
      const exclude = ["refs/heads/topics/other"];
      const expected = await findOrResignViolations(bun, "topics/x", "main", exclude, defaultRunGit);
      const got = await driver.ask("attribution", { repo: rust, branch: "topics/x", base: "main", exclude });
      expect(got).toEqual({ violations: plain(expected.violations), newTip: expected.newTip ?? null });
      expect(snapshot(rust)).toEqual(snapshot(bun));
    }, CASE_MS);
  }
  test("a branch that is not there cannot be read", async () => {
    const repo = newRepo();
    expect(await driver.ask("attribution", { repo, branch: "gone", base: "main", exclude: [] })).toEqual({ violations: null, newTip: null });
    expect(await findOrResignViolations(repo, "gone", "main", [], defaultRunGit)).toEqual({ violations: null });
  }, CASE_MS);
});

describe("landing into a live checkout", () => {
  const BASE = "one\ntwo\nthree\nfour\nfive\nsix\nseven\n";
  const FILES = ["a", "shared", "card", "bin", "new file è"];
  const scenes: Record<string, (repo: string) => void> = {
    "nothing uncommitted": () => {},
    "a staged file the card does not touch": (r) => { write(r, "a", "mine\n"); git(r, "add", "a"); write(r, "new file è", "untracked\n"); },
    "another line of the same file": (r) => write(r, "shared", BASE.replace("seven", "SEVEN")),
    "another line, staged": (r) => { write(r, "shared", BASE.replace("seven", "SEVEN")); git(r, "add", "shared"); },
    "the same line": (r) => write(r, "shared", BASE.replace("one", "mine")),
    "staged and edited again": (r) => { write(r, "shared", BASE.replace("seven", "SEVEN")); git(r, "add", "shared"); write(r, "shared", BASE.replace("five", "FIVE")); },
    "an untracked file in the way": (r) => write(r, "card", "mine\n"),
    "a mode change": (r) => chmodSync(join(r, "shared"), 0o755),
    // Same length as the committed bytes: within one second git can take the file for unchanged
    // once the index is copied (a Bun defect, the same in Rust), so the edit gets its own mtime.
    "not text": (r) => { write(r, "bin", Buffer.from([0xff, 0xfe, 0x00])); utimesSync(join(r, "bin"), new Date(1_000_000_000_000), new Date(1_000_000_000_000)); },
    "deleted here, changed there": (r) => rmSync(join(r, "shared")),
  };
  for (const [name, dirty] of Object.entries(scenes)) {
    test(name, async () => {
      const repo = newRepo();
      commit(repo, "a", "a\n", "a");
      commit(repo, "bin", Buffer.from([0xff, 0x00, 0x01]), "bin");
      commit(repo, "shared", BASE, "shared");
      git(repo, "switch", "-qc", "topics/card");
      write(repo, "card", "card\n");
      write(repo, "bin", Buffer.from([0xff, 0x00, 0x02]));
      commit(repo, "shared", BASE.replace("one", "ONE"), "card");
      git(repo, "switch", "-q", "main");
      dirty(repo);
      const [bun, rust] = twins(repo);

      const photo = await photographWork(defaultRunGit, bun, "t/è😀", 7);
      expect(await driver.ask("photograph", { repo: rust, task: "t/è😀", now: 7 })).toBe(photo!);
      expect(git(rust, "rev-parse", `${photo}^{tree}`)).toBe(git(bun, "rev-parse", `${photo}^{tree}`));
      const target = "topics/card";
      expect(await driver.ask("precheck", { repo: rust, target })).toEqual(plain(await precheckLiveCheckout(defaultRunGit, bun, target)));
      expect(await driver.ask("advance", { repo: rust, target })).toEqual(plain(await advanceLiveCheckout(defaultRunGit, bun, target)));
      for (const copy of [bun, rust]) git(copy, "update-ref", "-d", photo!);
      expect(snapshot(rust, FILES)).toEqual(snapshot(bun, FILES));

      const live = { shared: "old live\n", a: "old a\n" };
      write(bun, "shared", "newer\n"); write(rust, "shared", "newer\n");
      expect(await driver.ask("restore", { repo: rust, live, staged: ["a"] }))
        .toEqual(await restoreLiveFiles(defaultRunGit, bun, new Map(Object.entries(live)), new Set(["a"])));
      expect(snapshot(rust, FILES)).toEqual(snapshot(bun, FILES));
    }, CASE_MS);
  }

  test("a branch git does not know, and the sweep of old photos", async () => {
    const repo = newRepo();
    // The path of the copy is in no message: both run on the same folder, which nothing writes.
    expect(await driver.ask("precheck", { repo, target: "gone" })).toEqual(plain(await precheckLiveCheckout(defaultRunGit, repo, "gone")));
    git(repo, "update-ref", "refs/topics/land-carry/old", commit(repo, "o", "o", "old", "2020-01-01T00:00:00Z"));
    git(repo, "update-ref", "refs/topics/land-carry/new", commit(repo, "n", "n", "new", "2020-01-10T00:00:00Z"));
    const [bun, rust] = twins(repo);
    const now = Date.parse("2020-01-20T00:00:00Z");
    expect(await driver.ask("prunePhotos", { repo: rust, now, days: 14 })).toEqual(await pruneLandCarryRefs(defaultRunGit, bun, now, 14));
    expect(snapshot(rust)).toEqual(snapshot(bun));
  }, CASE_MS);
});

describe("undoing the realign merge", () => {
  const scenes: Record<string, (repo: string) => void> = {
    "untouched": () => {},
    "an uncommitted edit elsewhere": (r) => write(r, "card", "edited"),
    "an uncommitted edit the reset would lose": (r) => write(r, "shared", "mine"),
    "a commit of the agent": (r) => commit(r, "later", "1", "later"),
    "an amended merge": (r) => { write(r, "later", "1"); git(r, "add", "-A"); run(r, ["commit", "-q", "--amend", "--no-edit"], { GIT_COMMITTER_DATE: "2026-07-01T10:00:00Z" }); },
    "another branch": (r) => git(r, "switch", "-q", "main"),
    "a detached head": (r) => git(r, "switch", "-q", "--detach"),
    "a rebase in progress": (r) => mkdirSync(join(r, ".git/rebase-merge")),
  };
  for (const live of [true, false]) for (const [name, change] of Object.entries(scenes)) {
    test(`${name} (${live ? "live" : "throwaway"})`, async () => {
      const repo = newRepo();
      git(repo, "switch", "-qc", "topics/x");
      const before = commit(repo, "card", "1", "card");
      git(repo, "switch", "-q", "main");
      commit(repo, "shared", "main", "main moves");
      git(repo, "switch", "-q", "topics/x");
      git(repo, "merge", "-q", "--no-edit", "main");
      change(repo);
      const [bun, rust] = twins(repo);
      const merge = { branch: "topics/x", defaultBranch: "main", before, live };
      expect(await driver.ask("undo", { repo: rust, ...merge })).toBe(await undoLandMerge(defaultRunGit, { cwd: bun, ...merge }) as string);
      expect(snapshot(rust, ["card", "shared"])).toEqual(snapshot(bun, ["card", "shared"]));
    }, CASE_MS);
  }
});

describe("the refs of the deliveries", () => {
  test("safe names only", async () => {
    for (const task of ["5837be63-aaaa", "", "-x", "a..b", "a.lock", "a.", "a/b", "a b", "è", "x".repeat(128), "x".repeat(129)]) {
      expect(await driver.ask("refName", { task }), task).toBe(deliveryRefName(task) as string);
    }
  });
  test("a commit is kept, anything else is not, and the sweep drops the expired only", async () => {
    const repo = newRepo();
    const sha = git(repo, "rev-parse", "HEAD");
    const [bun, rust] = twins(repo);
    const asked = { full: sha, short: sha.slice(0, 7), tree: git(repo, "rev-parse", "HEAD^{tree}"), gone: "f".repeat(40), word: "HEAD", open: sha, undated: sha, unknown: sha, fresh: sha, ["a/b"]: sha };
    for (const [task, commitId] of Object.entries(asked)) {
      expect(await driver.ask("keep", { repo: rust, task, commit: commitId }), task).toBe(await keepDeliveryCommit({ repoPath: bun, taskId: task, commit: commitId }));
    }
    const old = "2026-01-01T00:00:00.000Z";
    const lives: Record<string, { status: string | null; completedAt: string | null }> = {
      full: { status: "done", completedAt: old }, short: { status: "done", completedAt: "2026-01-01T02:00:00+02:00" }, open: { status: "review", completedAt: old },
      undated: { status: "done", completedAt: "soon" }, unknown: { status: null, completedAt: null }, fresh: { status: "done", completedAt: "2026-06-01T00:00:00.000Z" },
    };
    const now = Date.parse("2026-06-02T00:00:00Z");
    for (const days of [0, 90]) {
      expect(await driver.ask("pruneRefs", { repo: rust, lives, now, days })).toEqual(plain(await pruneDeliveryRefs({ repoPath: bun, lifeOf: (id) => lives[id]!, now, retentionDays: days })));
      expect(snapshot(rust)).toEqual(snapshot(bun));
    }
    expect(await driver.ask("pruneRefs", { repo: join(root, "nowhere"), lives, now, days: 90 })).toBeNull();
  }, CASE_MS);
});

test("a delivery in conflict with origin's main", async () => {
  const repo = newRepo();
  git(repo, "remote", "add", "origin", repo);
  mkdirSync(join(repo, "scripts"));
  commit(repo, "scripts/bloat-baseline.json", "1\n", "baseline");
  for (const [branch, files] of Object.entries({ code: ["README.md", "scripts/bloat-baseline.json"], baseline: ["scripts/bloat-baseline.json"], clean: ["free"] })) {
    git(repo, "switch", "-qc", `topics/${branch}`, "main");
    for (const file of files) commit(repo, file, `${branch}\n`, file);
  }
  git(repo, "switch", "-q", "main");
  commit(repo, "README.md", "main\n", "main");
  commit(repo, "scripts/bloat-baseline.json", "2\n", "main");
  for (const branch of ["topics/code", "topics/baseline", "topics/clean", "topics/gone"]) {
    expect(await driver.ask("conflict", { repo, branch }), branch).toBe(await conflictRefusalForBranch(repo, branch) as string);
  }
  expect(await driver.ask("conflict", { repo, branch: "topics/code" })).toContain("- README.md");
}, CASE_MS);

test("the files a land would bring, and the ones the checks name", async () => {
  const repo = newRepo();
  commit(repo, "bunfig.toml", 'preload = ["./tests/setup/preload.ts"]\n', "bunfig");
  commit(repo, "scripts/run.ts", 'const pinned = "tests/unit/pinned.test.ts";\n', "script");
  commit(repo, "scripts/durations.json", '{"tests/unit/listed.test.ts":1}\n', "data");
  commit(repo, "package.json", '{"x":"docs/protocol.md"}\n', "package");
  commit(repo, ".github/workflows/ci.yml", "run: tests/integration/gate.test.ts\n", "ci");
  commit(repo, "old/name.ts", "x\n", "old");
  const remote = commit(repo, "client/remote.ts", "x\n", "remote only");
  git(repo, "switch", "-qc", "topics/x");
  const files = ["tests/setup/preload.ts", "tests/unit/pinned.test.ts", "tests/unit/listed.test.ts", "tests/integration/gate.test.ts", "docs/protocol.md", "docs/free è.md", "scripts/durations.json", "scripts/x.json.bak"];
  for (const file of files) commit(repo, file, "y\n", file);
  git(repo, "mv", "old/name.ts", "new-name.ts");
  const sha = commit(repo, "last", "z\n", "last");
  git(repo, "branch", "deadbeef");
  git(repo, "switch", "-q", "main");
  const compare = async () => {
    for (const tip of ["topics/x", sha, sha.slice(0, 9), "deadbeef", "gone", "", "0".repeat(40)]) {
      expect(await driver.ask("landingFiles", { repo, tip }), tip).toEqual(await landingFiles(repo, tip) as string[]);
    }
  };
  await compare();
  // A local main that is behind, then one that diverged.
  git(repo, "update-ref", "refs/remotes/origin/main", remote);
  git(repo, "reset", "-q", "--hard", "HEAD~1");
  await compare();
  expect(await driver.ask("landingFiles", { repo, tip: "topics/x" })).not.toContain("client/remote.ts");
  commit(repo, "local", "l", "local only");
  await compare();
  const many = [...files, ...Array.from({ length: 90 }, (_, i) => `docs/pad-${i}.md`), "tests/unit/pinned.test.ts"];
  for (const [commitId, asked] of [[sha, many], [sha, []], ["0".repeat(40), files], ["topics/x", files]] as const) {
    expect(await driver.ask("judge", { repo, commit: commitId, files: asked })).toEqual(await referencedByTheJudge(repo, commitId, asked) as string[]);
  }
}, CASE_MS);

/** Bun's verdict with the names of the Rust one. */
function named(v: verdicts.LandingVerdict) {
  const outcome = { dentro: "inside", superato: "superseded", fuori: "outside", "non-decidibile": "undecidable" }[v.esito]; // allow-italian: the values of Bun
  const by = v.superatoDa && { sha: v.superatoDa.sha, date: v.superatoDa.data, subject: v.superatoDa.subject, filesTouched: v.superatoDa.fileToccati };
  return { outcome, reason: v.motivo, searched: v.righe.cercate, present: v.righe.presenti, files: v.file, missingOnMain: v.assentiSuMain, supersededBy: by, commitsAfter: v.commitDopo };
}

describe("is the work of a branch on main", () => {
  const BRANCH = "2026-07-19T23:00:00+02:00";
  const LATER = "2026-07-22T11:00:00+02:00";
  type Scene = [work: (repo: string) => void, main: (repo: string) => void];
  const scenes: Record<string, Scene> = {
    "never landed": [(r) => commit(r, "src/a.ts", marks("a", 4), "work", BRANCH), () => {}],
    "squashed": [(r) => { commit(r, "src/a.ts", marks("a", 3), "one", BRANCH); commit(r, "src/a.ts", marks("a", 5), "two", BRANCH); }, (r) => commit(r, "src/a.ts", marks("a", 5), "squash", LATER)],
    "landed, then evolved": [(r) => commit(r, "src/a.ts", marks("a", 5), "work", BRANCH), (r) => commit(r, "src/a.ts", `// top\n${marks("a", 4)}let y = 2;\n`, "evolved", LATER)],
    "moved to another file": [(r) => commit(r, "src/a.ts", marks("a", 4), "work", BRANCH), (r) => commit(r, "src/moved.ts", marks("a", 4), "moved", LATER)],
    "redone by somebody else": [(r) => commit(r, "README.md", marks("a", 8), "work", BRANCH), (r) => commit(r, "README.md", marks("b", 3), "redone\twith a tab", LATER)],
    "two files, redone in three commits": [
      (r) => { commit(r, "README.md", marks("a", 4), "one", BRANCH); commit(r, "other.md", marks("c", 4), "two", BRANCH); },
      (r) => { commit(r, "other.md", "x\n", "first", LATER); commit(r, "README.md", "y\n", "second", "2026-07-23T11:00:00-05:00"); commit(r, "README.md", "z\n", "third", "2026-07-23T11:00:00+02:00"); }],
    "one file of two untouched on main": [
      (r) => { write(r, "extra.md", marks("c", 4)); commit(r, "README.md", marks("a", 4), "both", BRANCH); }, (r) => commit(r, "README.md", "y\n", "one of them", LATER)],
    "redone before, by the clock of another zone": [(r) => commit(r, "README.md", marks("a", 4), "work", "2026-07-20T01:00:00+09:00"), (r) => commit(r, "README.md", "y\n", "later in truth", "2026-07-19T20:00:00-05:00")],
    "generated files only": [(r) => commit(r, "bun.lock", marks("a", 4), "lock", BRANCH), () => {}],
    "an empty commit": [(r) => run(r, ["commit", "-q", "--allow-empty", "-m", "retrigger"], { GIT_COMMITTER_DATE: BRANCH }), () => {}],
    "an empty commit over somebody's work": [
      (r) => { commit(r, "src/a.ts", marks("a", 6), "work", BRANCH); git(r, "branch", "topics/other"); run(r, ["commit", "-q", "--allow-empty", "-m", "retrigger"], { GIT_COMMITTER_DATE: BRANCH }); }, () => {}],
    "short lines": [(r) => commit(r, "src/a.ts", "a\nb\n", "short", BRANCH), () => {}],
    "comments redone, code landed": [
      (r) => commit(r, "src/a.ts", `${marks("a", 4)}${"// a long comment about this module that will be written again N\n".repeat(1)}${Array.from({ length: 5 }, (_, i) => `// a long comment about this module that will be rewritten, line ${i}\n`).join("")}`, "work", BRANCH),
      (r) => commit(r, "src/a.ts", `let x;\n${marks("a", 4)}`, "landed", LATER)],
    "a quoted path and a removed file": [(r) => { git(r, "rm", "-q", "README.md"); commit(r, "src/è \"q\".ts", `++i;\n-- x\n${marks("a", 4)}`, "work", BRANCH); }, () => {}],
    "a binary": [(r) => commit(r, "img.png", Buffer.from([0, 1, 2, 255]), "binary", BRANCH), () => {}],
    "a merge of main": [
      (r) => { commit(r, "src/a.ts", marks("a", 4), "work", BRANCH); git(r, "switch", "-q", "main"); commit(r, "m", "m", "main moves", BRANCH); git(r, "switch", "-q", "topics/x"); git(r, "merge", "-q", "--no-edit", "main"); }, () => {}],
    "nothing at all": [() => {}, () => {}],
  };
  for (const [name, [work, main]] of Object.entries(scenes)) {
    test(name, async () => {
      const repo = newRepo();
      git(repo, "switch", "-qc", "topics/x");
      work(repo);
      const tip = git(repo, "rev-parse", "HEAD");
      git(repo, "switch", "-q", "main");
      main(repo);
      expect(await driver.ask("branchVerdict", { repo, branch: "topics/x" })).toEqual(plain(named(await verdicts.classifyBranchLanding(repo, "topics/x"))));
      expect(await driver.ask("commitVerdict", { repo, commit: tip })).toEqual(plain(named(await verdicts.classifyCommitLanding(repo, tip))));
      expect(await driver.ask("inTree", { repo, range: "main...topics/x" })).toEqual(await verdicts.contenutoGiaNellAlbero(repo, "main...topics/x") as boolean);
      expect(await driver.ask("contentProof", { repo, commit: tip, task: "abcdef12-3" })).toEqual(plain(await contentProof(defaultRunGit, repo, tip, "main", "abcdef12-3")));
      const own = git(repo, "rev-list", "main..topics/x").split("\n").filter(Boolean);
      expect(await driver.ask("squash", { repo, task: "abcdef12-3", branch: "topics/x", own })).toBe(await squashLandedOnMain(repo, { taskId: "abcdef12-3", branchName: "topics/x", ownCommits: own }));
      expect(await driver.ask("inMain", { repo, commit: tip, branch: "topics/x" })).toEqual([await commitInMain(repo, tip), await branchInMain(repo, "topics/x")]);
      expect(await driver.ask("mainLines", { repo })).toEqual([...await verdicts.indiceRigheMain(repo)].sort());
    }, CASE_MS);
  }

  test("what git cannot answer", async () => {
    const repo = newRepo();
    for (const [branch, mainRef] of [["gone", "main"], ["main", "trunk"]] as const) {
      expect(await driver.ask("branchVerdict", { repo, branch, mainRef })).toEqual(plain(named(await verdicts.classifyBranchLanding(repo, branch, { mainRef }))));
    }
    expect(await driver.ask("commitVerdict", { repo, commit: "0".repeat(40) })).toEqual(plain(named(await verdicts.classifyCommitLanding(repo, "0".repeat(40)))));
    expect(await driver.ask("inTree", { repo, range: "main...gone" })).toBeNull();
  }, CASE_MS);

  test("which lines count", async () => {
    const long = "const result = computeSomethingPrecise(alpha, beta, gamma, delta);";
    const lines = [long, `// ${long}`, `  * ${long}`, `#${long}`, `<!--${long}`, `/*${long}`, `import ${long}`, `imports ${long}`, `export  * from "${long}"`, `export * as x from "${long}"`,
      "=".repeat(70), "è".repeat(59) + "a", "è".repeat(58) + "a", "😀".repeat(30) + "a", "😀".repeat(29) + "a", `\u00a0${"a".repeat(59)}\u00a0`, `\u0085${"a".repeat(59)}`, `\ufeff${"a".repeat(60)}`];
    expect(await driver.ask("lineKinds", { lines })).toEqual(lines.map((l) => [verdicts.isRigaDistintiva(l), verdicts.isRigaDiSostanza(l)]));
  });

  test("a squash is found by card, by branch or by patch, and part of the work is not enough", async () => {
    const repo = newRepo();
    git(repo, "switch", "-qc", "topics/x");
    const own = [commit(repo, "a", "one\n", "a"), commit(repo, "b", "two\n", "b")];
    git(repo, "switch", "-q", "main");
    const same = async () => {
      const expected = await squashLandedOnMain(repo, { taskId: "abcdef12-3", branchName: "topics/x", ownCommits: own });
      expect(await driver.ask("squash", { repo, task: "abcdef12-3", branch: "topics/x", own })).toBe(expected);
      return expected;
    };
    expect(await same()).toBe(false);
    commit(repo, "a", "one\n", "another card, same patch");
    expect(await same()).toBe(false);
    commit(repo, "b", "two\n", "the other half");
    expect(await same()).toBe(true);
    for (const message of ["squash (card abcdef12)", "Merge topics/x by hand"]) {
      git(repo, "reset", "-q", "--hard", "HEAD~1");
      commit(repo, "z", message, message);
      expect(await same()).toBe(true);
    }
  }, CASE_MS);
});

describe("the landing audit", () => {
  const ID = "abcdef12-3456";
  interface Card { id: string; projectId: string; status: string; landingState: string | null; deliveryBranch: string | null; deliveryCommit: string | null }

  function delivered(): { repo: string; sha: string } {
    const repo = newRepo();
    git(repo, "switch", "-qc", "topics/x");
    const sha = commit(repo, "a.ts", marks("a", 5), "work");
    git(repo, "switch", "-q", "main");
    return { repo, sha };
  }
  const landing = (repo: string) => run(repo, ["merge", "-q", "--no-ff", "-m", `merge task ${ID}: x`, "topics/x"]);

  /** A board that writes down everything it is told. */
  function board(repo: string, card: Partial<Card>) {
    const now: Card = { id: ID, projectId: projectIdForPath(repo), status: "done", landingState: null, deliveryBranch: "topics/x", deliveryCommit: null, ...card };
    const said: unknown[] = [];
    const answers = {
      get: (id: string) => (id === ID ? { ...now } : null),
      recordLandingState: (a: { state: string; checkedAt?: string }) => { now.landingState = a.state; said.push({ ...a, checkedAt: undefined }); },
      addComment: (a: object) => { said.push(a); },
      broadcast: (frame: object) => { said.push(plain(frame)); },
      backfill: () => { said.push("backfill"); },
      log: (line: string) => { said.push(line); },
    };
    const wiring = {
      projectStore: { list: () => [] }, workspaceDir: join(root, "no-workspace"), extraPaths: () => [repo],
      svc: { ...answers, get: (id: string) => { const task = answers.get(id); return task && { task }; }, listLandingAuditCandidates: () => [{ ...now }] },
      broadcast: answers.broadcast, backfill: async () => answers.backfill(),
    } as unknown as AuditWiring;
    return { now, said, answers: answers as unknown as Answers, wiring };
  }

  async function same(repo: string, card: Partial<Card>, oneCard = false): Promise<string | null> {
    const [bun, rust] = [board(repo, card), board(repo, card)];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => { bun.said.push(line); });
    let expected: unknown = null;
    try { expected = plain(oneCard ? await auditOneLanding(bun.wiring, ID) : await runLandingAudit(bun.wiring)); } finally { log.mockRestore(); }
    const got = await driver.ask("audit", oneCard ? { repo, one: ID } : { repo, tasks: [rust.now] }, rust.answers);
    expect(got).toEqual(expected as object);
    expect(plain(rust.said)).toEqual(plain(bun.said));
    expect(rust.now).toEqual(bun.now);
    return bun.now.landingState;
  }

  test("outside main: said once, silent in review, silent after a land", async () => {
    const { repo, sha } = delivered();
    for (const status of ["done", "review"]) for (const landingState of [null, "unlanded"]) for (const one of [false, true]) {
      expect(await same(repo, { deliveryCommit: sha, status, landingState }, one)).toBe("unlanded");
    }
    expect(await same(repo, { deliveryCommit: null })).toBeNull();
    expect(await same(repo, { deliveryCommit: null }, true)).toBeNull();
    expect(await same(repo, { deliveryCommit: null, landingState: "unlanded" })).toBe("unverifiable");
    expect(await same(repo, { deliveryCommit: "f".repeat(40), deliveryBranch: null })).toBe("unverifiable");
  }, CASE_MS);

  test("landed by a merge, taken back, and a second round", async () => {
    const { repo, sha } = delivered();
    landing(repo);
    for (const status of ["done", "review"]) expect(await same(repo, { deliveryCommit: sha, status })).toBe("landed");
    expect(await same(repo, { deliveryCommit: null, deliveryBranch: null, landingState: "unlanded" })).toBe("landed");
    git(repo, "switch", "-q", "topics/x");
    const second = commit(repo, "b.ts", "short", "second round");
    git(repo, "switch", "-q", "main");
    expect(await same(repo, { deliveryCommit: second, status: "review" })).not.toBe("landed");
    run(repo, ["revert", "--no-edit", "-m", "1", "HEAD"], { GIT_COMMITTER_DATE: "2026-08-01T10:00:00Z" });
    expect(await same(repo, { deliveryCommit: sha })).toBe("unlanded");
  }, CASE_MS);

  test("landed by a squash: a done card yes, a card in review only when a merge is seen", async () => {
    const { repo, sha } = delivered();
    commit(repo, "a.ts", `let changed;\n${marks("a", 3)}`, "adapted (card abcdef12)");
    expect(await same(repo, { deliveryCommit: sha })).toBe("landed");
    expect(await same(repo, { deliveryCommit: sha, status: "review" })).toBe("unverifiable");
    git(repo, "branch", "-qD", "topics/x");
    expect(await same(repo, { deliveryCommit: sha })).toBe("landed");
  }, CASE_MS);

  test("on the local main only, then published", async () => {
    const { repo, sha } = delivered();
    git(repo, "update-ref", "refs/remotes/origin/main", "main");
    landing(repo);
    // Defect of Bun, reproduced: while the branch lives, the local main counts as "another branch", so
    // the branch has no commit of its own beyond origin/main and a done card reads landed, unpublished.
    expect(await same(repo, { deliveryCommit: sha })).toBe("landed");
    expect(await same(repo, { deliveryCommit: sha, status: "review" })).toBe("unpushed");
    git(repo, "branch", "-qD", "topics/x");
    expect(await same(repo, { deliveryCommit: sha })).toBe("unpushed");
    git(repo, "update-ref", "refs/remotes/origin/main", "main");
    expect(await same(repo, { deliveryCommit: sha })).toBe("landed");
  }, CASE_MS);

  test("superseded work and an empty delivery commit", async () => {
    const repo = newRepo();
    git(repo, "switch", "-qc", "topics/x");
    const work = commit(repo, "README.md", marks("a", 5), "work");
    const empty = (run(repo, ["commit", "-q", "--allow-empty", "-m", "retrigger"]), git(repo, "rev-parse", "HEAD"));
    git(repo, "switch", "-q", "main");
    expect(await same(repo, { deliveryCommit: empty })).toBe("unlanded");
    commit(repo, "README.md", marks("b", 5), "redone", "2026-07-22T11:00:00+02:00");
    await same(repo, { deliveryCommit: work });
    await same(repo, { deliveryCommit: empty });
  }, CASE_MS);

  test("the candidates of a pass", async () => {
    const path = join(root, "tasks.db");
    const db = new Database(path);
    db.run(`CREATE TABLE tasks (id INTEGER PRIMARY KEY, project_id TEXT, status TEXT, archived INTEGER, delivery_branch TEXT, delivery_commit TEXT,
      prior_branch TEXT, prior_commit TEXT, landing_state TEXT, landing_checked_at TEXT, landing_witnessed INTEGER)`);
    const insert = db.prepare("INSERT INTO tasks VALUES (NULL,'p',?,?,?,?,?,?,?,?,?)");
    const texts = [null, "", "v"];
    db.transaction(() => {
      for (const status of ["done", "review", "todo"]) for (const branch of texts) for (const sha of texts) for (const prior of texts) for (const priorSha of texts)
        for (const state of [null, "landed", "unlanded", "unverifiable", "superseded", "unpushed"]) for (const checked of [null, "2026-01-02T00:00:00.000Z", "2026-01-02T00:00:00.001Z"])
          for (const witnessed of [null, 1]) insert.run(status, 0, branch, sha, prior, priorSha, state, checked, witnessed);
      insert.run("done", 1, "v", "v", null, null, null, null, null);
    })();
    // Ids are text on the board.
    db.run("CREATE TABLE copy AS SELECT CAST(id AS TEXT) AS id, project_id, status, archived, delivery_branch, delivery_commit, prior_branch, prior_commit, landing_state, landing_checked_at, landing_witnessed FROM tasks");
    db.run("DROP TABLE tasks");
    db.run("ALTER TABLE copy RENAME TO tasks");
    const nowIso = "2026-01-03T00:00:00.000Z";
    const expected = listLandingAuditCandidates(db, nowIso);
    expect(expected.length).toBeGreaterThan(100);
    expect(await driver.ask("candidates", { db: path, nowIso })).toEqual(plain(expected));
    db.close();
  }, CASE_MS);
});

describe("merged pull requests", () => {
  const pulls = (nodes: unknown[], more = false) => JSON.stringify({ data: { repository: { defaultBranchRef: { name: "main" }, pullRequests: { pageInfo: { hasNextPage: more }, nodes } } } });
  const node = { number: 1, baseRefName: "main", headRefOid: "sha", mergeCommit: { oid: "m" } };
  const answers: Record<string, [string, number]> = {
    "the commit itself": [pulls([node]), 0],
    "a descendant": [pulls([{ ...node, headRefOid: "descendant" }]), 0],
    "another branch as base": [pulls([{ ...node, baseRefName: "release" }]), 0],
    "fields missing": [pulls([{ number: 2 }]), 0],
    "none": [pulls([]), 0],
    "one page of many": [pulls([node], true), 0],
    "too many": [pulls(Array.from({ length: 21 }, () => node)), 0],
    "no repository": ['{"data":{"repository":null}}', 0],
    "a failure": ["gh: rate limited", 1],
    "not JSON": ["<html>", 0],
  };
  for (const [name, [stdout, code]] of Object.entries(answers)) {
    test(name, async () => {
      const repo = newRepo();
      const bin = join(repo, "bin");
      write(repo, "bin/answer", stdout);
      // The fake `gh` writes down how it was called: the two must ask the same.
      write(repo, "bin/gh", `#!/bin/sh\nprintf '%s\\n' "$@" >> "${bin}/asked"\ncat "${bin}/answer"\nexit ${code}\n`);
      chmodSync(join(bin, "gh"), 0o755);
      const viaShell = async (argv: string[], cwd: string) => {
        const r = Bun.spawnSync([join(bin, "gh"), ...argv.slice(1)], { cwd, stdout: "pipe", stderr: "pipe" });
        return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
      };
      const got = await fetchMergedPullRequests(repo, "o/n", "topics/x", viaShell);
      const asked = readFileSync(join(bin, "asked"), "utf8");
      rmSync(join(bin, "asked"));
      const path = process.env.PATH;
      process.env.PATH = `${bin}:${path}`;
      const own = startDriver();
      process.env.PATH = path;
      const rust = await own.ask("mergedPulls", { repo, slug: "o/n", branch: "topics/x", sha: "sha" });
      own.stop();
      expect(readFileSync(join(bin, "asked"), "utf8")).toBe(asked);
      expect(rust.carries).toBe(await mergedPullRequestCarries(got, "sha", async (_sha, head) => head === "descendant"));
      if (got.ok) expect(rust.list).toEqual(got.value.map((p) => ({ number: p.number, mergeCommit: p.mergeCommit, headRefOid: p.headRefOid, mergedAt: p.mergedAt ?? null, intoDefault: p.intoDefault })));
      // The words of a JSON error are the parser's own.
      else if (name === "not JSON") expect(rust.error).toStartWith("gh api graphql: unreadable answer (");
      else expect(rust.error).toBe(got.error);
    }, CASE_MS);
  }

  test("which merge closes which card, and what the card is told", async () => {
    const [early, late] = ["2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z"];
    for (const deliveryCommit of [null, "h"]) for (const reopenedAt of [null, early, late, "x"]) for (const headRefOid of [null, "h", "o"])
      for (const mergedAt of [null, early, late]) for (const [status, landingState, number, ends] of [["review", null, 7, "done"], ["in_progress", "unlanded", null, "done"], ["odd", "unlanded", 7, "review"], ["todo", null, 0, null]] as const) {
        const card = { id: "t", status, landingState, branch: "b", repoPath: "/r", deliveryCommit, reopenedAt };
        const pr = { number, state: "MERGED" as const, mergedAt, inMergeQueue: false, mergeCommit: "m", intoDefault: true, headRefOid, ejected: null };
        const recorder = () => {
          const said: unknown[] = [];
          return { said, settleLanded: (a: object) => { said.push(a); return ends && { status: ends }; }, recordLandingState: (a: object) => { said.push(a); }, addComment: (a: object) => { said.push(a); } };
        };
        const [bun, rust] = [recorder(), recorder()];
        const closed = closeCardMergedOnGithub(bun, card, pr, () => "now");
        const got = await driver.ask("settle", { card, pr }, { ...rust, settleLanded: (a: object) => rust.settleLanded(a)?.status ?? null } as unknown as Answers);
        expect(got).toEqual({ isCards: mergedPrIsCards(card, pr), closed: closed?.status ?? null });
        expect(plain(rust.said)).toEqual(plain(bun.said));
      }
  }, CASE_MS);
});

describe("publishing the card's branch", () => {
  const TASK = "5837be63-aaaa";
  /** A repo and its bare origin; both copies get their own. */
  function scene(prepare: (repo: string, origin: string) => void): Array<{ repo: string; origin: string }> {
    const base = join(root, `p${++serial}`);
    mkdirSync(base);
    return ["bun", "rust"].map((side) => {
      const [repo, origin] = [join(base, side), join(base, `${side}.git`)];
      git(base, "init", "-q", "--bare", "-b", "main", origin);
      git(base, "clone", "-q", origin, repo);
      git(repo, "switch", "-qC", "main");
      for (const [k, v] of [["user.name", "T"], ["user.email", "t@example.com"]]) git(repo, "config", k!, v!);
      commit(repo, "a", "1", "base");
      git(repo, "push", "-q", "origin", "main");
      git(repo, "switch", "-qc", "topics/x");
      commit(repo, "b", "2", "work");
      prepare(repo, origin);
      return { repo, origin };
    });
  }
  function github(over: Parameters<typeof fakePort>[0] = {}) {
    const did: unknown[] = [];
    const pull = (number: number, headRefName: string, title: string, isDraft = true) => ({ number, url: `u${number}`, headRefName, title, isDraft });
    const { port } = fakePort({
      draftPullRequest: async (_cwd, repo, branch, title, body) => { did.push(["draft", repo, branch, title, body]); return { ok: true, value: { number: 20, url: "u20" } }; },
      openPullRequests: async () => ({ ok: true, value: [pull(20, "topics/x", "board: topics/x"), pull(11, "topics/old", "board: topics/old (card 5837be63)"), pull(12, "topics/ready", "x (card 5837be63)", false), pull(13, "topics/else", "x (card 99999999)")] }),
      setPullRequestTitle: async (_cwd, _repo, n, title) => { did.push(["title", n, title]); return { ok: true, value: "titled" }; },
      closePullRequest: async (_cwd, _repo, n, comment) => { did.push(["close", n, comment]); return { ok: true, value: "closed" }; },
      branchRuns: async () => ({ ok: true, value: [] }),
      ...over,
    });
    return { port, did };
  }
  type Asked = { branch?: string; mode?: "github" | "publish-script" | "none"; commit?: string | null; task?: string | null };

  async function same(sides: Array<{ repo: string; origin: string }>, asked: Asked, over: Parameters<typeof fakePort>[0] = {}, times = 1) {
    const { branch = "topics/x", mode = "github", commit: sha = null, task = TASK } = asked;
    const [bun, rust] = [github(over), github(over)];
    const unwrap = async <T>(got: Promise<{ ok: true; value: T } | { ok: false; error: string }>) => { const r = await got; if (!r.ok) throw new Error(r.error); return r.value; };
    const answers: Answers = {
      githubRepo: (cwd) => unwrap(rust.port.repo(cwd)),
      draftPullRequest: (cwd, repo, b, title, body) => unwrap(rust.port.draftPullRequest(cwd, repo, b, title, body)),
      openPullRequests: (cwd, repo) => unwrap(rust.port.openPullRequests(cwd, repo)),
      setPullRequestTitle: (cwd, repo, n, title) => unwrap(rust.port.setPullRequestTitle!(cwd, repo, n, title)),
      closeOtherRounds: async (input) => (await closeOtherRounds(rust.port, input)).problems,
      mergedPullRequests: async (cwd, repo, b) => (rust.port.mergedPullRequests ? unwrap(rust.port.mergedPullRequests(cwd, repo, b)) : []),
      remoteHead: (cwd, b) => unwrap(rust.port.remoteHead(cwd, b)),
    };
    resetPublishCachesForTests();
    await driver.ask("forgetPublished", {});
    let last: { refusal: string | null } | null = null;
    for (let i = 0; i < times; i++) {
      const expected = await publishDeliveryBranch(sides[0]!.repo, branch, mode, undefined, undefined, (r, b, t) => openDraftPullRequest(r, b, t, bun.port), sha, task);
      await Bun.sleep(20); // the cleanup of Bun runs on its own
      const got = await driver.ask("publish", { repo: sides[1]!.repo, branch, mode, commit: sha, task, now: i }, answers);
      const words = (text: string | null) => text?.replaceAll(sides[1]!.repo, "<repo>").replaceAll(sides[0]!.repo, "<repo>").replaceAll(sides[1]!.origin, "<origin>").replaceAll(sides[0]!.origin, "<origin>") ?? null;
      const merged = expected.merged ? { ...expected.merged, mergedAt: expected.merged.mergedAt ?? null } : null;
      expect({ ...got, refusal: words(got.refusal) }).toEqual({ refusal: words(expected.refusal), prUrl: expected.prUrl ?? null, merged });
      last = got;
    }
    expect(plain(rust.did)).toEqual(plain(bun.did));
    expect(git(sides[1]!.origin, "for-each-ref")).toBe(git(sides[0]!.origin, "for-each-ref"));
    return { last: last!, did: rust.did };
  }

  test("pushed, its draft opened and tagged, earlier rounds closed, and all of it once per tip", async () => {
    const { last, did } = await same(scene(() => {}), {}, {}, 2);
    expect(last.refusal).toBeNull();
    expect(did.map((d) => (d as unknown[])[0])).toEqual(["draft", "title", "close"]);
  }, CASE_MS);

  test("a branch already merged at its tip opens no draft", async () => {
    const sides = scene(() => {});
    const head = "a".repeat(40);
    for (const [intoDefault, headRefOid, drafts] of [[true, head, 0], [true, "0".repeat(40), 1], [false, head, 1]] as const) {
      const pr = { number: 9, state: "MERGED" as const, mergeCommit: "m", headRefOid, intoDefault, mergedAt: "2026-12-24T10:00:00Z", armed: false, dequeued: false };
      const over = { mergedPullRequests: async () => ({ ok: true as const, value: [pr] }), remoteHead: async () => ({ ok: true as const, value: head }) };
      const { did } = await same(sides, {}, over);
      expect(did.filter((d) => (d as unknown[])[0] === "draft")).toHaveLength(drafts);
    }
  }, CASE_MS);

  test("what refuses the review", async () => {
    const gone = scene((repo) => { git(repo, "switch", "-q", "main"); git(repo, "branch", "-qD", "topics/x"); });
    expect((await same(gone, {})).last.refusal).toContain("neither in this checkout nor on origin");
    const hidden = scene((_repo, origin) => git(origin, "config", "receive.hideRefs", "refs/heads/topics/x"));
    expect((await same(hidden, {})).last.refusal).toContain("could not publish");
    expect((await same(scene(() => {}), { mode: "publish-script" })).last.refusal).toContain("not on the local main");
    expect((await same(scene(() => {}), { commit: "f".repeat(40) })).last.refusal).toContain("is not on origin");
    const refused = { draftPullRequest: async () => ({ ok: false as const, error: "not logged in" }) };
    expect((await same(scene(() => {}), {}, refused)).last.refusal).toContain("could not be opened");
  }, CASE_MS);

  test("what lets it through", async () => {
    expect((await same(scene((repo) => git(repo, "branch", "-f", "main", "topics/x")), { mode: "publish-script" })).last.refusal).toBeNull();
    const published = scene((repo) => { git(repo, "push", "-q", "origin", "topics/x"); git(repo, "switch", "-q", "main"); git(repo, "branch", "-qD", "topics/x"); });
    expect((await same(published, { commit: git(published[0]!.origin, "rev-parse", "topics/x") })).last.refusal).toBeNull();
    for (const asked of [{ mode: "none" as const }, { branch: "main" }, { branch: "-bad" }, { branch: "a..b" }, { task: null }, { commit: "not a sha" }]) expect((await same(scene(() => {}), asked)).last.refusal).toBeNull();
    expect((await same(scene((repo) => git(repo, "remote", "remove", "origin")), {})).last.refusal).toBeNull();
    const noDiff = { draftPullRequest: async () => ({ ok: false as const, error: "No commits between main and x" }) };
    expect((await same(scene(() => {}), {}, noDiff)).last.refusal).toBeNull();
    expect((await same(scene(() => {}), {}, { repo: async () => ({ ok: false as const, error: "not GitHub" }) })).last.refusal).toBeNull();
  }, CASE_MS);
});
