/** `ownCommitsSince` counts only the branch's own commits: what a merge of main brings in is not a fix.  @covers KANBAN-15 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { ownCommitsSince } from "./tasks-git";

const dir = mkdtempSync(join(tmpdir(), "own-commits-"));
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

function git(...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8", timeout: 30_000, env: gitEnv() });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
function commit(file: string, msg: string) {
  writeFileSync(join(dir, file), msg);
  git("add", file);
  git("commit", "-m", msg);
}

describe("ownCommitsSince", () => {
  test("a main that touches the cited file, merged in, is not an own commit; a real one is", async () => {
    git("init", "-b", "main");
    commit("shared.ts", "base");
    git("checkout", "-b", "card");
    const red = git("rev-parse", "HEAD");
    git("checkout", "main");
    commit("shared.ts", "main moves the shared file");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("checkout", "card");
    git("merge", "main", "--no-edit");
    expect(await ownCommitsSince(dir, red)).toEqual([]);
    commit("own.ts", "own fix");
    const got = await ownCommitsSince(dir, red);
    expect(got?.map((c) => c.files)).toEqual([["own.ts"]]);
  }, 30_000);
});
