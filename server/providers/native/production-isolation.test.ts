/**
 * A native chat bound to the production checkout gets a checkout of its own; any other folder is left as is.
 *
 * @covers RGATE-14
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

  test("the checkout is sparse: folders a chat never reads are not written, specs and E2E are", async () => {
    for (const d of ["landing", "openspec", "tests/e2e", "server"]) mkdirSync(join(prod, d), { recursive: true });
    writeFileSync(join(prod, "landing", "big.md"), "x".repeat(1000));
    writeFileSync(join(prod, "openspec", "spec.md"), "spec\n");
    writeFileSync(join(prod, "tests", "e2e", "a.spec.ts"), "export {};\n");
    writeFileSync(join(prod, "server", "app.ts"), "export {};\n");
    git(prod, "add", "-A");
    git(prod, "commit", "-q", "-m", "files");
    const ws = (await ensureIsolatedWorkspace(prod, "topic:sparse", prod, { root }))!;
    expect(existsSync(join(ws, "server", "app.ts"))).toBe(true);
    expect(existsSync(join(ws, "openspec", "spec.md"))).toBe(true);
    expect(existsSync(join(ws, "tests", "e2e", "a.spec.ts"))).toBe(true);
    expect(existsSync(join(ws, "landing"))).toBe(false);
    // The tracked file is still there for git: status is clean, and disabling sparse materializes it.
    expect(new TextDecoder().decode(git(ws, "status", "--porcelain").stdout).trim()).toBe("");
    // A chat can add a new spec and a new E2E file (git add refuses paths outside a sparse definition).
    writeFileSync(join(ws, "openspec", "new.md"), "n\n");
    writeFileSync(join(ws, "tests", "e2e", "new.spec.ts"), "n\n");
    expect(git(ws, "add", "-A").exitCode).toBe(0);
    git(ws, "sparse-checkout", "disable");
    expect(existsSync(join(ws, "landing", "big.md"))).toBe(true);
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
