/**
 * The inspector runs the delivery's tests in a checkout with no packages of its
 * own: it must lend it the ones of the repository, `client/` included, or every
 * client test that imports a package comes out red for no fault of the delivery.
 *
 * @covers LAND-17
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runGit } from "../lib/run-git";
import { inspectDelivery } from "./scheduled-review-inspect";

const TEST_PATH = "client/src/lib/uses-dep.test.ts";

let root = "";
let repo = "";
let commit = "";
let previousWorktrees: string | undefined;

function write(path: string, content: string): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content);
}

async function git(...args: string[]): Promise<string> {
  const run = await runGit(repo, args, { timeoutMs: 30_000 });
  if (run.code !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "review-inspect-"));
  repo = join(root, "repo");
  previousWorktrees = process.env.TOPICS_WORKTREES_DIR;
  process.env.TOPICS_WORKTREES_DIR = join(root, "worktrees");

  write(".gitignore", "node_modules\n");
  write(TEST_PATH, [
    `import { expect, test } from "bun:test";`,
    `import value from "only-in-client";`,
    `test("the client package resolves", () => expect(value).toBe(1));`,
    "",
  ].join("\n"));
  write("client/node_modules/only-in-client/package.json", `{"name":"only-in-client","main":"index.js"}`);
  write("client/node_modules/only-in-client/index.js", "module.exports = 1;\n");
  await git("init", "--quiet");
  await git("add", "-A");
  await git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "fixture");
  commit = await git("rev-parse", "HEAD");
  await git("update-ref", "refs/remotes/origin/main", commit);
});

afterAll(() => {
  if (previousWorktrees === undefined) delete process.env.TOPICS_WORKTREES_DIR;
  else process.env.TOPICS_WORKTREES_DIR = previousWorktrees;
  rmSync(root, { recursive: true, force: true });
});

describe("inspectDelivery", () => {
  test("a client test that imports a client package is green, and the repository keeps its packages", async () => {
    const report = await inspectDelivery(repo, "abcdef12-0000", commit, [TEST_PATH]);

    expect(report).toEqual({ kind: "green", tested: [TEST_PATH] });
    expect(existsSync(join(repo, "client/node_modules/only-in-client/index.js"))).toBe(true);
  });
});
