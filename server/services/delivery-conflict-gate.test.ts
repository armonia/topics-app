/**
 * @covers KANBAN-11
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { conflictRefusalForBranch } from "./delivery-conflict-gate";

const root = mkdtempSync(join(tmpdir(), "conflict-gate-"));
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

const git = (cwd: string, ...args: string[]): string => {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe", env: gitEnv() });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
};
const commit = (dir: string, file: string, text: string) => { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), text); git(dir, "add", file); git(dir, "commit", "-q", "-m", file); };

function repo(): string {
  const remote = join(root, `r-${Math.random().toString(36).slice(2)}`);
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  const mine = `${remote}-m`;
  git(root, "clone", "-q", remote, mine);
  git(mine, "checkout", "-q", "-B", "main");
  commit(mine, "shared.txt", "base\n");
  git(mine, "push", "-q", "origin", "main");
  git(mine, "checkout", "-q", "-b", "topics/x");
  return mine;
}

describe("a delivery in conflict with main goes back to the agent", () => {
  test("lists the conflicting files", async () => {
    const dir = repo();
    commit(dir, "shared.txt", "branch\n");
    git(dir, "checkout", "-q", "main");
    commit(dir, "shared.txt", "main\n");
    git(dir, "push", "-q", "origin", "main");
    const msg = await conflictRefusalForBranch(dir, "topics/x");
    expect(msg).toContain("git rebase origin/main");
    expect(msg).not.toContain("git merge origin/main");
    expect(msg).toContain("- shared.txt");
  });

  test("a branch that merges cleanly passes", async () => {
    const dir = repo();
    commit(dir, "own.txt", "mine\n");
    expect(await conflictRefusalForBranch(dir, "topics/x")).toBeNull();
  });

  test("a conflict on a generated baseline alone passes: the land regenerates it", async () => {
    const dir = repo();
    commit(dir, "scripts/bloat-baseline.json", "{\"a\":2}\n");
    git(dir, "checkout", "-q", "main");
    commit(dir, "scripts/bloat-baseline.json", "{\"a\":1}\n");
    git(dir, "push", "-q", "origin", "main");
    expect(await conflictRefusalForBranch(dir, "topics/x")).toBeNull();
  });

  test("a baseline plus a code file still goes back", async () => {
    const dir = repo();
    commit(dir, "scripts/bloat-baseline.json", "{\"a\":2}\n");
    commit(dir, "shared.txt", "branch\n");
    git(dir, "checkout", "-q", "main");
    commit(dir, "scripts/bloat-baseline.json", "{\"a\":1}\n");
    commit(dir, "shared.txt", "main\n");
    git(dir, "push", "-q", "origin", "main");
    const msg = await conflictRefusalForBranch(dir, "topics/x");
    expect(msg).toContain("- shared.txt");
  });
});
