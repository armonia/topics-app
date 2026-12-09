/**
 * @covers KANBAN-141
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { branchesFromReflog, strayBranches, strayBranchesReason } from "./stray-branches";

const sh = (cwd: string, cmd: string) => {
  const r = Bun.spawnSync(["bash", "-c", cmd], { cwd });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
};

describe("stray branches", () => {
  let dir = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "stray-"));
    sh(dir, "git init -q -b main && git config user.email a@b.c && git config user.name t && git commit -q --allow-empty -m base");
    sh(dir, "git checkout -q -b card");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("parses branch names out of reflog subjects", () => {
    expect(branchesFromReflog("checkout: moving from card to fix/x\ncommit: y")).toEqual(["card", "fix/x"]);
  });

  test("a branch the worktree visited with its own commit is reported", async () => {
    sh(dir, "git checkout -q -b fix/real");
    writeFileSync(join(dir, "f.txt"), "fix");
    sh(dir, "git add f.txt && git commit -q -m fix && git checkout -q card");
    const stray = await strayBranches(dir, "card");
    expect(stray).toEqual([{ branch: "fix/real", ahead: 1 }]);
    expect(strayBranchesReason("card", stray!)).toContain("fix/real (1 commit)");
  });

  test("once the commits are in the delivered branch nothing is reported", async () => {
    sh(dir, "git merge -q fix/real");
    expect(await strayBranches(dir, "card")).toEqual([]);
  });
});
