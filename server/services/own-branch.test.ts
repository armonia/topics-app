/**
 * The branch of a card's worktree is asked without stopping the server.
 *
 * On 28/12 the held resumes asked it at every retry, with a synchronous git: on a
 * loaded machine the server stood still for about five seconds in every six.
 *
 * @covers LOOP-SPAWN-01
 */
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { branchAheadOfMain } from "./own-branch";

const path = process.env.PATH;
const dirs: string[] = [];
afterEach(() => {
  process.env.PATH = path;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A `git` first in the PATH that takes 300 ms, writes down each call and answers for a branch two commits ahead. */
function slowGit(ahead = "echo 2"): { repo: string; calls: () => number } {
  const dir = mkdtempSync(join(tmpdir(), "own-branch-"));
  dirs.push(dir);
  const [bin, repo, log] = [join(dir, "bin"), join(dir, "repo"), join(dir, "calls")];
  mkdirSync(bin);
  mkdirSync(repo);
  writeFileSync(log, "");
  writeFileSync(join(bin, "git"), `#!/bin/sh\necho x >> '${log}'\nsleep 0.3\ncase "$*" in\n*abbrev-ref*) echo topics/card;;\n*verify*) echo abc;;\n*rev-list*) ${ahead};;\nesac\n`);
  chmodSync(join(bin, "git"), 0o755);
  process.env.PATH = `${bin}:${path}`;
  return { repo, calls: () => readFileSync(log, "utf8").split("\n").length - 1 };
}

test("the event loop stays alive while a slow git answers", async () => {
  const { repo, calls } = slowGit();
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 20);
  const branch = await branchAheadOfMain(repo);
  clearInterval(timer);
  expect(branch).toBe("topics/card");
  expect(calls()).toBe(3);
  // 900 ms of git: a synchronous spawn leaves no room for a single tick.
  expect(ticks).toBeGreaterThan(5);
});

test("a git that fails is «cannot tell», not a branch", async () => {
  const { repo } = slowGit("exit 128");
  expect(await branchAheadOfMain(repo)).toBeNull();
});
