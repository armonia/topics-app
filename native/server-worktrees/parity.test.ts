/**
 * @covers RUSTSRV-05
 * The Rust driver held to what Bun's own functions answered on the same inputs
 * (recorded in `parity.cases.json`); what is still in `shared/` is called now.
 * Repositories are made here.
 *
 *   cargo build --release --manifest-path native/server-worktrees/Cargo.toml
 *   bun test native/server-worktrees/parity.test.ts
 */
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isConflicted } from "../../shared/git-conflict";
import { batchEditUnifiedDiff } from "../../shared/multi-edit-diff";
import { recordedCases } from "../recorded";
import { startDriver } from "./driver";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { bunShared } from "../bun-shared";

const { clampInto } = bunShared(import.meta.path, "worktree-settings");

const driver = startDriver();
const cases = recordedCases(import.meta.path);
/** What Bun answered for `key`. */
function said<T = any>(key: string): T {
  return cases.take<T>(key);
}
const roots: string[] = [];
afterAll(() => {
  driver.stop();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { env: gitEnv(), cwd, encoding: "utf8" }).trim();
}

function commit(dir: string, file: string, content = file) {
  writeFileSync(join(dir, file), content);
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", file);
}

/** A repository on `main` with a worktree on `work`, then `change` applied to it. */
function repo(change: (repo: string, wt: string) => void = () => {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-wt-")));
  roots.push(root);
  const main = join(root, "repo");
  mkdirSync(main);
  sh(main, "init", "-q", "-b", "main");
  sh(main, "config", "user.name", "t");
  sh(main, "config", "user.email", "t@localhost");
  commit(main, "a.txt");
  const wt = join(root, "worktrees", "work");
  sh(main, "worktree", "add", "-q", "-b", "work", wt);
  change(main, wt);
  return { repo: main, wt };
}

const unregister = (main: string) => rmSync(join(main, ".git/worktrees/work"), { recursive: true, force: true });

const SCENARIOS: Record<string, (repo: string, wt: string) => void> = {
  clean: () => {},
  modified: (_, wt) => writeFileSync(join(wt, "a.txt"), "changed"),
  untracked: (_, wt) => writeFileSync(join(wt, "new file.txt"), "x"),
  junkOnly: (_, wt) => writeFileSync(join(wt, ".claude-task-summary.md"), "x"),
  staged: (_, wt) => {
    writeFileSync(join(wt, "b.txt"), "x");
    sh(wt, "add", "-A");
  },
  renamed: (_, wt) => sh(wt, "mv", "a.txt", "z.txt"),
  ownCommit: (_, wt) => commit(wt, "b.txt"),
  cherryPicked: (main, wt) => {
    commit(wt, "b.txt");
    commit(main, "c.txt");
    sh(main, "cherry-pick", "work");
  },
  detached: (_, wt) => {
    sh(wt, "checkout", "-q", "--detach");
    writeFileSync(join(wt, "new.txt"), "x");
  },
  midMerge: (main, wt) => {
    commit(wt, "a.txt", "theirs");
    commit(main, "a.txt", "ours");
    try {
      sh(wt, "merge", "main");
    } catch {
      // The conflict is the point.
    }
  },
  unregistered: (main) => unregister(main),
  unregisteredDirty: (main, wt) => {
    writeFileSync(join(wt, "new.txt"), "x");
    unregister(main);
  },
  noGit: (_, wt) => rmSync(join(wt, ".git")),
};

const withoutStamp = (value: any) =>
  JSON.parse(JSON.stringify(value).replace(/\d{4}-\d{2}-\d{2}T\d{6}Z/g, "STAMP").replace(/\b[0-9a-f]{40}\b/g, "SHA"));

describe("git and the protections, on real repositories", () => {
  for (const [name, change] of Object.entries(SCENARIOS)) {
    test(name, async () => {
      // Bun ran on a twin of this repository: some of these calls write.
      const rust = repo(change);

      expect(await driver.call("worktreeRegistrationLost", { path: rust.wt })).toBe(said(`${name}: registration lost`));
      expect(await driver.call("worktreeHasNoGit", { path: rust.wt })).toBe(said(`${name}: no git`));
      expect(await driver.call("isOwnGitRoot", { path: rust.wt })).toBe(said(`${name}: own root`));
      expect(await driver.call("worktreeHasUncommitted", { absPath: rust.wt })).toBe(said(`${name}: uncommitted`));
      expect(await driver.call("worktreeHasUncommitted", { absPath: rust.wt, repoPath: rust.repo, branch: "work" })).toBe(
        said(`${name}: uncommitted, with the repository`),
      );
      for (const baseRef of ["main", "nowhere"]) {
        const got = await driver.call("guardBranchDelete", { repoPath: rust.repo, branch: "work", baseRef });
        expect(withoutStamp(got)).toEqual(said(`${name}: guard from ${baseRef}`));
      }
      expect(await driver.call("guardBranchDelete", { repoPath: rust.repo, branch: "missing" })).toEqual(
        said(`${name}: guard of a missing branch`),
      );
      const saved: any = await driver.call("commitWorktreeResidue", { path: rust.wt });
      const expected = said(`${name}: residue`);
      expect({ ...saved, commit: !!saved.commit }).toEqual(expected);
      expect(await driver.call("worktreeHasUncommitted", { absPath: rust.wt })).toBe(said(`${name}: uncommitted afterwards`));
    });
  }
});

describe("pure decisions", () => {
  test("every input of the collector", async () => {
    const inputs: any[] = [];
    const flags = [false, true];
    for (const taskStatus of [null, "backlog", "todo", "in_progress", "review", "done"] as const)
      for (const mode of ["branch", "reuse", "detached"] as const)
        for (const bits of Array.from({ length: 64 }, (_, i) => i))
          for (const idle of [null, 3, 9.5]) {
            const [taskArchived, hasRealDirt, unregistered, mergedIntoMain, branchGone, canCommitResidue] = [0, 1, 2, 3, 4, 5].map((b) => flags[(bits >> b) & 1]!);
            const input = { taskStatus, mode, taskArchived: taskArchived!, hasRealDirt: hasRealDirt!, unregistered, mergedIntoMain: mergedIntoMain!, branchGone, canCommitResidue, idleDays: idle, abandonAfterDays: 7 };
            inputs.push(input);
          }
    expect(inputs.length).toBe(3456);
    const bun = said<unknown[]>("collector");
    for (const [i, input] of inputs.entries()) expect(await driver.call("decideWorktreeReap", input)).toEqual(bun[i] as never);
  }, 60_000);

  test("post land and ghost rows", async () => {
    for (const outcome of ["landed", "nothing", "conflict", "skipped"] as const)
      for (const branchAfter of ["gone", "merged", "unmerged"] as const)
        for (const dirtAfter of [[], ["a", "b"]])
          for (const dirtReadable of [true, false]) {
            const input = { outcome, branchAfter, dirtAfter, dirtReadable };
            expect(await driver.call("decidePostLandReap", input)).toEqual(said(`post land ${JSON.stringify(input)}`));
          }
    for (const taskStatus of [null, "todo", "review", "done"] as const)
      for (const taskArchived of [false, true])
        for (const deliveryLanded of [null, false, true]) {
          const input = { taskStatus, taskArchived, deliveryLanded };
          expect(await driver.call("decideGhostRow", input)).toEqual(said(`ghost ${JSON.stringify(input)}`));
        }
  });

  test("text rules", async () => {
    for (const path of [".topics-daemon/x", "graphify-out/g.json", ".claude-task-summary.md", "src/graphify-out/x", "a.ts", ""])
      expect(await driver.call("isWorktreeJunk", { path })).toBe(said(`junk ${path}`));
    for (const porcelain of ["", " M a.ts\n?? b\n", "R  old -> new\n", 'R  "graphify-out/a b" -> "c d"\n', "?? graphify-out/x\n M é.txt\n", "M\n"])
      expect(await driver.call("realDirtPaths", { porcelain })).toEqual(said(`dirt ${porcelain}`));
    for (const reason of ["task 'todo' attivo", "fermo da 12 giorni e 3 ore ", "nessun numero"])
      expect(await driver.call("normalizeKeepReason", { reason })).toBe(said(`keep ${reason}`));
    for (const status of ["AA", "DD", "UU", "AU", "M ", "??", "", "U"])
      expect(await driver.call("isConflicted", { status })).toBe(isConflicted(status));
    for (const seconds of [0, 951_782_400, 1_798_074_818])
      expect(await driver.call("custodyRefName", { branch: "topics/x", seconds })).toBe(said(`custody ${seconds}`));
  });
});

describe("parsers and text", () => {
  test("porcelain and numstat", async () => {
    const porcelain = [" M a.ts\0?? dir/\0R  dir/new\0dir/old\0", "", "x\0AM sub/é x\0", "C  a\0"];
    for (const text of porcelain) {
      expect(await driver.call("parsePorcelainZ", { text })).toEqual(said(`porcelain ${text}`));
      for (const prefix of ["", "dir/", "sub/"]) {
        expect(await driver.call("scopeToPrefix", { text, prefix })).toEqual(said(`scope ${prefix} ${text}`));
        expect(await driver.call("statusOfPrefix", { text, prefix })).toBe(said(`status ${prefix} ${text}`));
      }
    }
    for (const text of ["", "1\t2\ta.ts\0-\t-\timg.png\0", "3\t0\t\0old\0new\0", "3\t0\t\0old\0", "junk\0"])
      expect(await driver.call("parseNumstatZ", { text })).toEqual(said(`numstat ${text}`));
  });

  test("prefix inside a repository", async () => {
    const { repo: main } = repo((r) => mkdirSync(join(r, "a/b"), { recursive: true }));
    for (const [i, path] of [main, join(main, "a/b"), join(main, "missing"), tmpdir()].entries())
      expect(await driver.call("repoPrefixOf", { path, root: main })).toEqual(said(`prefix ${i}`));
  });

  test("dates, names, bounds, edits", async () => {
    const now = 1_800_000_000;
    const ages = [-5, 0, 1, 89, 90, 3600, 5399, 5400, 129_599, 129_600];
    for (let day = 1; day < 2200; day += 3) ages.push(day * 86_400);
    const dates = said<string[]>("relative dates");
    for (const [i, age] of ages.entries()) expect(await driver.call("gitRelativeDate", { then: now - age, now })).toBe(dates[i]!);
    for (const name of ["a", "A", "a-1", "-a", "a_b", "", "a".repeat(64), "a".repeat(65), "é"])
      expect(await driver.call("isValidWorktreeName", { name })).toBe(said(`name ${name}`));
    for (const n of [null, "5", 0, 1, 2.5, 7.49, 1e9, -3])
      expect(await driver.call("clampInto", { n, min: 1, max: 200, fallback: 20 })).toBe(clampInto(n, { min: 1, max: 200 }, 20));
    const edits = [{ old_string: "a\nb", new_string: "c" }, { old: "d", new: "" }, { old_string: 3 }, {}];
    expect(await driver.call("batchEditUnifiedDiff", { edits })).toBe(batchEditUnifiedDiff(edits));
  });
});
