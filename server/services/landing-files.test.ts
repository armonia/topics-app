/**
 * The files an automatic land would bring to main, on a real repository.
 *
 * `listOwnCommits` drops the commit the pruning writes to save a dirty worktree
 * (`RESIDUE_SUBJECT`), but the merge brings it: the paths that decide "a person
 * must look" have to come from what the merge brings, not from the own-commit
 * count.  @covers LAND-05
 */
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { landingFiles, referencedByTheJudge } from "./landing-files";
import type { GitRunner } from "../../scripts/lib/git/own-commits";
import { classifyDelivery } from "./auto-land";
import { RESIDUE_SUBJECT } from "../../scripts/lib/git/worktree-residue";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { slackMs } from "../../tests/helpers/time-slack";

const created: string[] = [];
afterEach(() => { for (const d of created.splice(0)) rmSync(d, { recursive: true, force: true }); });
const WITH_REAL_GIT = slackMs(30_000);

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { env: gitEnv(), cwd, stdio: ["ignore", "pipe", "pipe"] }).toString("utf8");
}
function commit(cwd: string, path: string, body: string, message: string): void {
  mkdirSync(join(cwd, path, ".."), { recursive: true });
  writeFileSync(join(cwd, path), body);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", message);
}
function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "branch-files-"));
  created.push(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "commit.gpgsign", "false");
  commit(dir, "radice.txt", "r\n", "radice");
  return dir;
}

describe("landingFiles", () => {
  test("a commit gives the paths of THAT commit: what the branch gained afterwards is not in them", async () => {
    const dir = repo();
    git(dir, "switch", "-q", "-c", "topics/x");
    commit(dir, "server/lib/a.ts", "a\n", "ramo: a");
    const offered = git(dir, "rev-parse", "HEAD").trim();
    commit(dir, "server/routes/auth.ts", "x\n", "ramo: dopo");
    git(dir, "switch", "-q", "main");

    expect(await landingFiles(dir, offered)).toEqual(["server/lib/a.ts"]);
    expect((await landingFiles(dir, "topics/x"))?.sort()).toEqual(["server/lib/a.ts", "server/routes/auth.ts"]);
  }, WITH_REAL_GIT);

  test("an abbreviated commit works as the full one; a commit the repo does not have is unknown", async () => {
    const dir = repo();
    git(dir, "switch", "-q", "-c", "topics/x");
    commit(dir, "server/lib/a.ts", "a\n", "ramo: a");
    const full = git(dir, "rev-parse", "HEAD").trim();
    git(dir, "switch", "-q", "main");

    expect(await landingFiles(dir, full.slice(0, 9))).toEqual(["server/lib/a.ts"]);
    expect(await landingFiles(dir, "0000000000000000000000000000000000000001")).toBeNull();
    expect(await landingFiles(dir, "")).toBeNull();
  }, WITH_REAL_GIT);

  test("a pruning-residue commit still shows its files: the merge carries them", async () => {
    const dir = repo();
    git(dir, "switch", "-q", "-c", "topics/x");
    commit(dir, "server/lib/a.ts", "a\n", "ramo: a");
    commit(dir, "server/routes/auth.ts", "x\n", RESIDUE_SUBJECT);
    git(dir, "switch", "-q", "main");

    const files = await landingFiles(dir, "topics/x");

    expect(files?.sort()).toEqual(["server/lib/a.ts", "server/routes/auth.ts"]);
    expect(classifyDelivery(files!)).toEqual({ tier: "person", files: ["server/routes/auth.ts"] });
  }, WITH_REAL_GIT);

  test("a rename does not hide the path it came from or the one it went to", async () => {
    const dir = repo();
    commit(dir, "server/routes/auth.ts", "x\n", "base");
    git(dir, "switch", "-q", "-c", "topics/x");
    mkdirSync(join(dir, "server/lib"), { recursive: true });
    git(dir, "mv", "server/routes/auth.ts", "server/lib/ok.ts");
    git(dir, "commit", "-q", "-m", "rinomina");
    git(dir, "switch", "-q", "main");

    expect((await landingFiles(dir, "topics/x"))?.sort()).toEqual(["server/lib/ok.ts", "server/routes/auth.ts"]);
  }, WITH_REAL_GIT);

  test("a stale local main does not count: the base is origin/main when the local main is its ancestor", async () => {
    const dir = repo();
    commit(dir, "client/src/x.tsx", "x\n", "remote only");
    const remoteTip = git(dir, "rev-parse", "HEAD").trim();
    git(dir, "reset", "-q", "--hard", "HEAD~1");
    git(dir, "update-ref", "refs/remotes/origin/main", remoteTip);
    git(dir, "switch", "-q", "-c", "topics/x", remoteTip);
    commit(dir, "server/a.ts", "a\n", "ramo: a");
    git(dir, "switch", "-q", "main");

    expect(await landingFiles(dir, "topics/x")).toEqual(["server/a.ts"]);
  }, WITH_REAL_GIT);

  test("without a remote ref, or with a local main ahead of it, the local main is the base", async () => {
    const dir = repo();
    git(dir, "switch", "-q", "-c", "topics/x");
    commit(dir, "server/a.ts", "a\n", "ramo: a");
    git(dir, "switch", "-q", "main");
    expect(await landingFiles(dir, "topics/x")).toEqual(["server/a.ts"]);

    const old = git(dir, "rev-parse", "HEAD").trim();
    commit(dir, "client/src/y.tsx", "y\n", "local ahead");
    git(dir, "update-ref", "refs/remotes/origin/main", old);
    git(dir, "switch", "-q", "-c", "topics/z");
    commit(dir, "server/b.ts", "b\n", "ramo: b");
    git(dir, "switch", "-q", "main");
    expect(await landingFiles(dir, "topics/z")).toEqual(["server/b.ts"]);
  }, WITH_REAL_GIT);

  test("a diverged local main stays the base even with a remote ref present", async () => {
    const dir = repo();
    commit(dir, "client/src/x.tsx", "x\n", "remote only");
    const remoteTip = git(dir, "rev-parse", "HEAD").trim();
    git(dir, "reset", "-q", "--hard", "HEAD~1");
    commit(dir, "client/src/y.tsx", "y\n", "local only");
    git(dir, "update-ref", "refs/remotes/origin/main", remoteTip);
    git(dir, "switch", "-q", "-c", "topics/x");
    commit(dir, "server/a.ts", "a\n", "ramo: a");
    git(dir, "switch", "-q", "main");

    expect(await landingFiles(dir, "topics/x")).toEqual(["server/a.ts"]);
  }, WITH_REAL_GIT);

  test("a custom mainRef picks its own local and remote refs", async () => {
    const dir = repo();
    git(dir, "branch", "-m", "trunk");
    commit(dir, "client/src/x.tsx", "x\n", "remote only");
    const remoteTip = git(dir, "rev-parse", "HEAD").trim();
    git(dir, "reset", "-q", "--hard", "HEAD~1");
    git(dir, "update-ref", "refs/remotes/origin/trunk", remoteTip);
    git(dir, "switch", "-q", "-c", "topics/x", remoteTip);
    commit(dir, "server/a.ts", "a\n", "ramo: a");
    git(dir, "switch", "-q", "trunk");

    expect(await landingFiles(dir, "topics/x", { mainRef: "trunk" })).toEqual(["server/a.ts"]);
  }, WITH_REAL_GIT);

  test("a branch or a repo git cannot read is unknown, never empty", async () => {
    const dir = repo();
    expect(await landingFiles(dir, "topics/non-esiste")).toBeNull();
    expect(await landingFiles(join(dir, "nowhere"), "topics/x")).toBeNull();
  }, WITH_REAL_GIT);
});

describe("referencedByTheJudge: files that bunfig.toml, scripts/, package.json or .github/ name", () => {
  /** A repo whose bar configuration names a few files, and a card that touches them and others. */
  function judged(): { dir: string; sha: string } {
    const dir = repo();
    commit(dir, "bunfig.toml", 'preload = ["./tests/setup/bun-test-preload.ts"]\n', "bunfig");
    commit(dir, "scripts/run-shards.ts", 'import { slack } from "../tests/helpers/time-slack";\nconst only = ["tests/unit/pinned.test.ts"];\n', "script");
    commit(dir, "package.json", '{ "scripts": { "doctor": "bun scripts/x.ts docs/board-protocol.md" } }\n', "package");
    commit(dir, ".github/workflows/ci.yml", "run: bun test tests/integration/gate.test.ts\n", "ci");
    git(dir, "switch", "-q", "-c", "topics/x");
    for (const f of ["tests/setup/bun-test-preload.ts", "tests/helpers/time-slack.ts", "tests/unit/pinned.test.ts", "tests/integration/gate.test.ts",
      "docs/board-protocol.md", "docs/free-note.md", "tests/unit/free.test.ts", "server/lib/free.test.ts"]) commit(dir, f, "x\n", `ramo: ${f}`);
    const sha = git(dir, "rev-parse", "HEAD").trim();
    git(dir, "switch", "-q", "main");
    return { dir, sha };
  }

  test("the preload, an imported helper (named without its extension), a script's list, a CI step and a document a script parses are named", async () => {
    const { dir, sha } = judged();
    const files = (await landingFiles(dir, sha))!;
    expect(await referencedByTheJudge(dir, sha, files)).toEqual([
      "docs/board-protocol.md", "tests/helpers/time-slack.ts", "tests/integration/gate.test.ts", "tests/setup/bun-test-preload.ts", "tests/unit/pinned.test.ts",
    ]);
  }, WITH_REAL_GIT);

  test("a file nothing names stays out, and a delivery of such files is classified as alone", async () => {
    const { dir, sha } = judged();
    const free = ["docs/free-note.md", "tests/unit/free.test.ts", "server/lib/free.test.ts"];
    const named = await referencedByTheJudge(dir, sha, free);
    expect(named).toEqual([]);
    expect(classifyDelivery(free, new Set(named!)).tier).toBe("alone");
  }, WITH_REAL_GIT);

  test("the answer is as of the commit it is asked about, and a commit git does not have is unknown, never 'none named'", async () => {
    const { dir, sha } = judged();
    expect(await referencedByTheJudge(dir, "0000000000000000000000000000000000000001", ["docs/free-note.md"])).toBeNull();
    expect(await referencedByTheJudge(join(dir, "nowhere"), sha, ["docs/free-note.md"])).toBeNull();
    expect(await referencedByTheJudge(dir, sha, [])).toEqual([]);
  }, WITH_REAL_GIT);

  test("many files are asked in chunks and none is missed", async () => {
    const { dir, sha } = judged();
    const many = Array.from({ length: 120 }, (_, i) => `docs/pad-${i}.md`);
    expect(await referencedByTheJudge(dir, sha, [...many, "docs/board-protocol.md"])).toEqual(["docs/board-protocol.md"]);
  }, WITH_REAL_GIT);

  // e8a0ce90 (15/11): one unit test, refused because `scripts/test-unit-durations.json` lists every test file.
  test("a data list under scripts/ naming a test does not make it the judge, but editing the list itself does", async () => {
    const dir = repo();
    commit(dir, "scripts/test-unit-durations.json", '{"server/lib/block-persist-throttle.test.ts":1.2}\n', "durations");
    commit(dir, "scripts/run.ts", 'const pinned = "server/lib/pinned.test.ts";\n', "script");
    git(dir, "switch", "-q", "-c", "topics/x");
    for (const f of ["server/lib/block-persist-throttle.test.ts", "server/lib/pinned.test.ts"]) commit(dir, f, "x\n", `ramo: ${f}`);
    commit(dir, "scripts/test-unit-durations.json", '{"server/lib/block-persist-throttle.test.ts":0.1}\n', "ramo: durations");
    const sha = git(dir, "rev-parse", "HEAD").trim();
    git(dir, "switch", "-q", "main");
    expect(await referencedByTheJudge(dir, sha, ["server/lib/block-persist-throttle.test.ts"])).toEqual([]);
    expect(await referencedByTheJudge(dir, sha, ["server/lib/pinned.test.ts", "scripts/test-unit-durations.json"]))
      .toEqual(["server/lib/pinned.test.ts", "scripts/test-unit-durations.json"]);
    // Only data under scripts/ is the judge by being edited: a json elsewhere is judged by what names it.
    expect(await referencedByTheJudge(dir, sha, ["docs/scripts/data.json", "scripts/data.json.bak"])).toEqual([]);
  }, WITH_REAL_GIT);
});

/**
 * The git answers the real repos above do not produce: a remote ref missing or
 * empty, a hex-looking branch, a git that fails, more files than one grep call.
 * Each case is a decision of the land, so a wrong branch here lands or holds the
 * wrong card.  @covers LAND-17
 */
describe("landingFiles and referencedByTheJudge with a scripted git", () => {
  type Reply = { code: number; stdout: string };
  function scripted(reply: (args: string[]) => Reply): { run: GitRunner; calls: string[][] } {
    const calls: string[][] = [];
    const run: GitRunner = async (_cwd, args) => { calls.push(args); return reply(args); };
    return { run, calls };
  }
  const diffRange = (calls: string[][]): string | undefined => calls.find((a) => a[0] === "diff")?.[4];

  test("an empty tip has no landing files and asks git nothing", async () => {
    const { run, calls } = scripted(() => ({ code: 0, stdout: "" }));
    expect(await landingFiles("/r", "  ", { runGit: run })).toBeNull();
    expect(calls).toEqual([]);
  });

  test("a missing or empty origin ref keeps the local main as base", async () => {
    for (const remote of [{ code: 1, stdout: "abc\n" }, { code: 0, stdout: " \n" }]) {
      const { run, calls } = scripted((a) => (a[0] === "rev-parse" ? remote : { code: 0, stdout: "x.ts\0" }));
      expect(await landingFiles("/r", "topics/x", { runGit: run })).toEqual(["x.ts"]);
      expect(diffRange(calls)).toBe("refs/heads/main...refs/heads/topics/x");
      expect(calls.some((a) => a[0] === "merge-base")).toBe(false);
    }
  });

  test("a hex name that is not a commit, or only contains hex, stays a branch", async () => {
    const { run, calls } = scripted((a) => (a[0] === "rev-parse" ? { code: 1, stdout: "" } : { code: 0, stdout: "" }));
    await landingFiles("/r", "deadbeef", { runGit: run });
    expect(diffRange(calls)).toBe("refs/heads/main...refs/heads/deadbeef");
    for (const name of ["x-deadbeef", "deadbeef-x"]) {
      const s = scripted((a) => (a[0] === "rev-parse" ? { code: 0, stdout: "f".repeat(40) } : { code: 0, stdout: "" }));
      await landingFiles("/r", name, { runGit: s.run });
      expect(s.calls.filter((a) => a[0] === "rev-parse").map((a) => a[3])).toEqual(["refs/remotes/origin/main^{commit}"]);
    }
  });

  test("a commit git cannot resolve is not judged", async () => {
    for (const reply of [{ code: 128, stdout: "abc\n" }, { code: 0, stdout: "\n" }]) {
      const { run } = scripted(() => reply);
      expect(await referencedByTheJudge("/r", "abc1234", ["a.ts"], { runGit: run })).toBeNull();
    }
  });

  test("files go to git in chunks of 40, a failing grep stops the verdict", async () => {
    const files = Array.from({ length: 41 }, (_, i) => `server/f${i}.jsx`);
    const { run, calls } = scripted((a) => (a[0] === "rev-parse" ? { code: 0, stdout: "s\n" } : a.includes("server/f40") ? { code: 0, stdout: " server/f40 \n" } : { code: 1, stdout: "" }));
    expect(await referencedByTheJudge("/r", "s", files, { runGit: run })).toEqual(["server/f40.jsx"]);
    const searchCalls = calls.filter((a) => a[0] === "grep");
    expect(searchCalls.map((a) => a.filter((x) => x === "-e").length)).toEqual([40, 1]);
    expect(searchCalls[0]).toEqual(expect.arrayContaining(["bunfig.toml", "scripts", "package.json", ".github"]));
    const broken = scripted((a) => (a[0] === "rev-parse" ? { code: 0, stdout: "s\n" } : { code: 2, stdout: "" }));
    expect(await referencedByTheJudge("/r", "s", ["a.ts"], { runGit: broken.run })).toBeNull();
  });

  test("only a trailing code extension is dropped before matching", async () => {
    const { run, calls } = scripted((a) => (a[0] === "rev-parse" ? { code: 0, stdout: "s\n" } : { code: 1, stdout: "" }));
    await referencedByTheJudge("/r", "s", ["docs/a.ts.md", "web/b.jsx"], { runGit: run });
    expect(calls.find((a) => a[0] === "grep")).toEqual(expect.arrayContaining(["docs/a.ts.md", "web/b"]));
  });
});
