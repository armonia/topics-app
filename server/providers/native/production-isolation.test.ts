/**
 * A native chat bound to the production checkout gets a checkout of its own; any other folder is left as is.
 *
 * @covers RGATE-14
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../../../tests/setup/bun-test-preload";
import { ensureIsolatedWorkspace, isolatedPathFor, sessionWorkspace } from "./production-isolation";

const base = realpathSync(mkdtempSync(join(tmpdir(), "prod-isolation-")));
const prod = join(base, "prod");
const root = join(base, "worktrees");
const git = (cwd: string, ...args: string[]) => Bun.spawnSync(["git", "-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", "-c", "core.hooksPath=/dev/null", ...args], { env: gitEnv({}) });
Bun.spawnSync(["mkdir", "-p", prod]);
git(prod, "init", "-q", "-b", "main");
git(prod, "commit", "-q", "--allow-empty", "-m", "base");
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("native chat in the production checkout", () => {
  test("works in its own detached checkout, never in production", async () => {
    const ws = await ensureIsolatedWorkspace(prod, "topic:abc", prod, { root });
    expect(ws).not.toBe(prod);
    expect(ws!.startsWith(root)).toBe(true);
    expect(existsSync(join(ws!, ".git"))).toBe(true);
    expect(isolatedPathFor(prod, "topic:abc", prod, root)).toBe(ws);
    // Same session, same checkout: nothing made twice.
    expect(await ensureIsolatedWorkspace(prod, "topic:abc", prod, { root })).toBe(ws);
    expect(new TextDecoder().decode(git(prod, "symbolic-ref", "--short", "HEAD").stdout).trim()).toBe("main");
  });

  test("its checkout removed while the session lives: made again, the path never becomes production", async () => {
    const ws = await ensureIsolatedWorkspace(prod, "topic:gone", prod, { root });
    git(prod, "worktree", "remove", "--force", ws!);
    expect(existsSync(ws!)).toBe(false);
    // The session's folder is still the isolated one, even before it is made again.
    expect(sessionWorkspace(prod, "topic:gone", prod, root)).toBe(ws);
    expect(await ensureIsolatedWorkspace(prod, "topic:gone", prod, { root })).toBe(ws);
    expect(existsSync(join(ws!, ".git"))).toBe(true);
  });

  test("another folder is untouched", async () => {
    expect(await ensureIsolatedWorkspace(base, "topic:x", prod, { root })).toBe(base);
    expect(await ensureIsolatedWorkspace(null, "topic:x", prod, { root })).toBe(null);
  });

  test("a checkout that cannot be made fails the turn with a reason, never falls back to production", async () => {
    const fail = async () => ({ code: 128, stderr: "boom" });
    await expect(ensureIsolatedWorkspace(prod, "topic:fail", prod, { root, git: fail })).rejects.toThrow(/boom/);
  });
});
