/**
 * A new native chat takes over the checkout of a chat gone quiet instead of writing a full one;
 * a checkout that is live, recent, dirty or not on a remote branch is never taken.
 *
 * @covers RGATE-14
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../../../tests/setup/bun-test-preload";
import { claimNativeChat, setLiveNativeChatSource } from "../../services/native-chat-lock";
import { scratchId } from "../../services/worktree-scratch";
import { ensureIsolatedWorkspace } from "./production-isolation";

const base = realpathSync(mkdtempSync(join(tmpdir(), "prod-adopt-")));
const remote = join(base, "remote.git");
const prod = join(base, "prod");
const root = join(base, "worktrees");
const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", "-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", "-c", "core.hooksPath=/dev/null", ...args], { env: gitEnv({}) });
  return new TextDecoder().decode(r.stdout).trim();
};
Bun.spawnSync(["git", "init", "-q", "--bare", "-b", "main", remote], { env: gitEnv({}) });
Bun.spawnSync(["mkdir", "-p", prod]);
git(prod, "init", "-q", "-b", "main");
writeFileSync(join(prod, "a.txt"), "one\n");
git(prod, "add", "a.txt");
git(prod, "commit", "-q", "-m", "base");
git(prod, "remote", "add", "origin", remote);
git(prod, "push", "-q", "origin", "main");
git(prod, "fetch", "-q", "origin");
afterAll(() => { setLiveNativeChatSource(null); rmSync(base, { recursive: true, force: true }); });

const HOUR = 60 * 60_000;
function age(dir: string, ms = 5 * HOUR): void {
  const t = (Date.now() - ms) / 1000;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name !== ".git" && statSync(p).isDirectory()) age(p, ms);
    utimesSync(p, t, t);
  }
}
/** A chat's checkout made and left quiet for five hours. */
async function quiet(key: string, prep?: (ws: string) => void): Promise<string> {
  const ws = (await ensureIsolatedWorkspace(prod, key, prod, { root }))!;
  prep?.(ws);
  age(ws);
  claimNativeChat(scratchId(key), Date.now() - 5 * HOUR);
  return ws;
}

describe("native chat takes over a quiet checkout", () => {
  test("a clean quiet checkout moves to the new chat, at origin/main; the old path is gone", async () => {
    const old = await quiet("topic:old");
    const ws = await ensureIsolatedWorkspace(prod, "topic:new", prod, { root });
    expect(ws).not.toBe(old);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(join(ws!, ".git"))).toBe(true);
    expect(git(ws!, "rev-parse", "HEAD")).toBe(git(prod, "rev-parse", "origin/main"));
    expect(git(ws!, "status", "--porcelain")).toBe("");
    expect(git(prod, "worktree", "list")).toContain(ws!);
    expect(git(prod, "worktree", "list")).not.toContain(old);
    // The old chat coming back gets a checkout of its own again: two chats never share a folder.
    const back = await ensureIsolatedWorkspace(prod, "topic:old", prod, { root });
    expect(back).toBe(old);
    expect(back).not.toBe(ws);
    rmSync(root, { recursive: true, force: true });
    git(prod, "worktree", "prune");
  });

  test("the takeover follows origin/main when it moved on", async () => {
    await quiet("topic:behind");
    writeFileSync(join(prod, "a.txt"), "two\n");
    git(prod, "commit", "-q", "-am", "next");
    git(prod, "push", "-q", "origin", "main");
    const ws = await ensureIsolatedWorkspace(prod, "topic:fresh", prod, { root });
    expect(readFileSync(join(ws!, "a.txt"), "utf8")).toBe("two\n");
    expect(git(ws!, "rev-parse", "HEAD")).toBe(git(prod, "rev-parse", "origin/main"));
    rmSync(root, { recursive: true, force: true });
    git(prod, "worktree", "prune");
  });

  test("never taken: live, recently claimed, dirty, not on a remote branch", async () => {
    const live = await quiet("topic:live");
    setLiveNativeChatSource(() => [scratchId("topic:live")]);
    const recent = await quiet("topic:recent");
    claimNativeChat(scratchId("topic:recent"), Date.now());
    const dirty = await quiet("topic:dirty", (w) => writeFileSync(join(w, "notes.md"), "mine"));
    const local = await quiet("topic:local", (w) => git(w, "commit", "-q", "--allow-empty", "-m", "mine"));
    const ws = await ensureIsolatedWorkspace(prod, "topic:newcomer", prod, { root });
    for (const p of [live, recent, dirty, local]) expect(existsSync(p)).toBe(true);
    expect(readFileSync(join(dirty, "notes.md"), "utf8")).toBe("mine");
    expect(existsSync(join(ws!, ".git"))).toBe(true);
    expect(git(ws!, "rev-parse", "HEAD")).toBe(git(prod, "rev-parse", "origin/main"));
    setLiveNativeChatSource(null);
  });
});
