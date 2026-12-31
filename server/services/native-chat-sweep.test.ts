/**
 * The native-chat sweep removes a checkout only when nothing in it can be lost,
 * and a removed checkout is made again by the next turn.
 *
 * @covers RGATE-14
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { ensureIsolatedWorkspace } from "../providers/native/production-isolation";
import { createNativeChatSweeper, sweepNativeChatCheckouts } from "./native-chat-sweep";
import { defaultRunGit } from "../../scripts/lib/git/own-commits";

const base = realpathSync(mkdtempSync(join(tmpdir(), "native-chat-sweep-")));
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
git(prod, "commit", "-q", "--allow-empty", "-m", "base");
writeFileSync(join(prod, ".gitignore"), "node_modules/\n.env\n");
git(prod, "add", ".gitignore");
git(prod, "commit", "-q", "-m", "ignore");
git(prod, "remote", "add", "origin", remote);
git(prod, "push", "-q", "origin", "main");
git(prod, "fetch", "-q", "origin");
afterAll(() => rmSync(base, { recursive: true, force: true }));

const HOUR = 60 * 60_000;
/** Every file and folder outside `.git`/`node_modules` back-dated `ms` (five days by default). */
function age(dir: string, ms = 5 * 24 * HOUR): void {
  const t = (Date.now() - ms) / 1000;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules") continue;
    const p = join(dir, name);
    if (name !== ".git" && statSync(p).isDirectory()) age(p, ms);
    utimesSync(p, t, t);
  }
}

async function checkout(key: string, prep?: (ws: string) => void, ageMs?: number): Promise<string> {
  const ws = (await ensureIsolatedWorkspace(prod, key, prod, { root }))!;
  // A plain install leaves node_modules: ignored, it must not keep the checkout.
  Bun.spawnSync(["mkdir", "-p", join(ws, "node_modules", "x")]);
  prep?.(ws);
  age(ws, ageMs);
  return ws;
}

const sweep = (live: string[] = []) => sweepNativeChatCheckouts({ root, listOnly: () => false, liveSessionKeys: () => live });

describe("native-chat sweep", () => {
  test("(1) clean, on remote, idle: removed and unregistered", async () => {
    const ws = await checkout("topic:clean");
    const r = await sweep();
    expect(r.removed).toContain(ws);
    expect(existsSync(ws)).toBe(false);
    expect(git(prod, "worktree", "list")).not.toContain(ws);
  });

  test("(2) dirty (untracked, modified or ignored .env): stays", async () => {
    const a = await checkout("topic:untracked", (ws) => writeFileSync(join(ws, "notes.md"), "x"));
    const b = await checkout("topic:modified", (ws) => writeFileSync(join(ws, ".gitignore"), "changed\n"));
    const c = await checkout("topic:env", (ws) => writeFileSync(join(ws, ".env"), "SECRET=1"));
    const r = await sweep();
    for (const ws of [a, b, c]) {
      expect(existsSync(ws)).toBe(true);
      expect(r.kept.find((k) => k.path === ws)?.reason).toBe("dirty");
    }
  });

  test("(3) commit not on any remote branch: stays", async () => {
    const ws = await checkout("topic:local-commit", (w) => git(w, "commit", "-q", "--allow-empty", "-m", "mine"));
    const r = await sweep();
    expect(existsSync(ws)).toBe(true);
    expect(r.kept.find((k) => k.path === ws)?.reason).toBe("not-on-remote");
  });

  test("(4) a file changed recently: stays", async () => {
    const ws = await checkout("topic:recent");
    utimesSync(join(ws, ".gitignore"), new Date(), new Date());
    const r = await sweep();
    expect(existsSync(ws)).toBe(true);
    expect(r.kept.find((k) => k.path === ws)?.reason).toBe("recent");
  });

  test("default idle window is 12 hours: 13 hours quiet goes, 6 hours quiet stays", async () => {
    const old = await checkout("topic:quiet-13h", undefined, 13 * HOUR);
    const fresh = await checkout("topic:quiet-6h", undefined, 6 * HOUR);
    const r = await sweep();
    expect(r.removed).toContain(old);
    expect(existsSync(fresh)).toBe(true);
    expect(r.kept.find((k) => k.path === fresh)?.reason).toBe("recent");
  });

  test("(5) live session: stays", async () => {
    const ws = await checkout("topic:live");
    const r = await sweep(["topic:live"]);
    expect(existsSync(ws)).toBe(true);
    expect(r.kept.find((k) => k.path === ws)?.reason).toBe("live");
  });

  test("(6) removed, then a new turn: made again", async () => {
    const ws = await checkout("topic:again");
    expect((await sweep()).removed).toContain(ws);
    expect(existsSync(ws)).toBe(false);
    expect(await ensureIsolatedWorkspace(prod, "topic:again", prod, { root })).toBe(ws);
    expect(existsSync(join(ws, ".git"))).toBe(true);
  });

  test("dirty after the check (race): git remove without --force refuses it", async () => {
    const ws = await checkout("topic:race", (w) => writeFileSync(join(w, "late.md"), "work"));
    // The status answers clean, as if the file was written right after the check.
    const lying = async (cwd: string, args: string[]) =>
      args[0] === "status" ? { code: 0, stdout: "" } : defaultRunGit(cwd, args);
    const r = await sweepNativeChatCheckouts({ root, git: lying, listOnly: () => false, liveSessionKeys: () => [] });
    expect(existsSync(join(ws, "late.md"))).toBe(true);
    expect(r.kept.find((k) => k.path === ws)?.reason).toBe("remove-refused");
  });

  test("race: a turn starting while the checkout is judged keeps it", async () => {
    const ws = await checkout("topic:turn-mid-judge");
    let turn = null as Promise<string | null> | null;
    const g = async (cwd: string, args: string[]) => {
      if (args[0] === "status" && cwd === ws && !turn) turn = ensureIsolatedWorkspace(prod, "topic:turn-mid-judge", prod, { root });
      return defaultRunGit(cwd, args);
    };
    const r = await sweepNativeChatCheckouts({ root, git: g, listOnly: () => false, liveSessionKeys: () => [] });
    expect(await turn).toBe(ws);
    expect(existsSync(join(ws, ".git"))).toBe(true);
    expect(r.kept.find((k) => k.path === ws)?.reason).toBe("claimed");
  });

  test("race: a turn arriving during the removal waits, then finds the checkout made again", async () => {
    const ws = await checkout("topic:turn-mid-remove");
    let turn = null as Promise<boolean> | null;
    const g = async (cwd: string, args: string[]) => {
      // Only on the removal of THIS checkout: the shared root still holds removable
      // checkouts from earlier tests, and a turn started on theirs claims ws first.
      if (args[0] === "worktree" && args[1] === "remove" && args[2] === ws && !turn) {
        // The turn asks while git removes; its tools run only after ensure resolves.
        turn = ensureIsolatedWorkspace(prod, "topic:turn-mid-remove", prod, { root }).then((p) => existsSync(join(p!, ".git")));
      }
      return defaultRunGit(cwd, args);
    };
    const r = await sweepNativeChatCheckouts({ root, git: g, listOnly: () => false, liveSessionKeys: () => [] });
    expect(r.removed).toContain(ws);
    expect(await turn).toBe(true);
    // Where the turn's tools run once the sweep is done: the folder must be there.
    expect(existsSync(join(ws, ".git"))).toBe(true);
  });

  test("race: a session gone live mid-run is read again right before removal", async () => {
    const ws = await checkout("topic:late-live");
    let calls = 0;
    const r = await sweepNativeChatCheckouts({ root, listOnly: () => false, liveSessionKeys: () => (calls++ === 0 ? [] : ["topic:late-live"]) });
    expect(existsSync(ws)).toBe(true);
    expect(r.kept.find((k) => k.path === ws)?.reason).toBe("live");
  });

  test("other worktrees of the repo with a missing folder keep their registration", async () => {
    const other = join(base, "elsewhere");
    git(prod, "worktree", "add", "-q", "--detach", other, "main");
    rmSync(other, { recursive: true, force: true });
    const ws = await checkout("topic:no-prune");
    expect((await sweep()).removed).toContain(ws);
    expect(git(prod, "worktree", "list", "--porcelain")).toContain(other);
    git(prod, "worktree", "prune");
  });

  test("a branch deleted on the remote no longer vouches for the checkout", async () => {
    const ws = await checkout("topic:gone-remote", (w) => {
      git(w, "commit", "-q", "--allow-empty", "-m", "only-here");
      git(w, "push", "-q", "origin", "HEAD:refs/heads/doomed");
    });
    git(prod, "fetch", "-q", "origin");
    Bun.spawnSync(["git", "-C", remote, "branch", "-q", "-D", "doomed"], { env: gitEnv({}) });
    const r = await sweep();
    expect(existsSync(ws)).toBe(true);
    expect(r.kept.find((k) => k.path === ws)?.reason).toBe("not-on-remote");
  });

  test("cap per run and hourly throttle", async () => {
    await checkout("topic:cap1");
    await checkout("topic:cap2");
    expect((await sweepNativeChatCheckouts({ root, listOnly: () => false, liveSessionKeys: () => [], maxPerRun: 1 })).removed.length).toBe(1);
    let now = 1_000_000;
    const sweeper = createNativeChatSweeper({ root, listOnly: () => false, liveSessionKeys: () => [], now: () => now });
    expect(await sweeper()).not.toBeNull();
    now += 30 * 60_000;
    expect(await sweeper()).toBeNull();
    now += 31 * 60_000;
    expect(await sweeper()).not.toBeNull();
  });
});

describe("worktree_gc_mode and what only the checkout remembers", () => {
  const lone = (ws: string): string => {
    git(ws, "commit", "-q", "--allow-empty", "-m", `only here ${ws}`);
    const sha = git(ws, "rev-parse", "HEAD");
    git(ws, "reset", "-q", "--hard", "HEAD~1");
    return sha;
  };

  test("on list the timed sweep removes nothing; switched to remove it goes at the next round, its lone commit under a ref", async () => {
    let sha = "";
    const ws = await checkout("topic:lone", (w) => { sha = lone(w); });
    let listOnly = true;
    const maybeSweep = createNativeChatSweeper({ root, liveSessionKeys: () => [], listOnly: () => listOnly });
    expect(await maybeSweep()).toBeNull();
    expect(existsSync(ws)).toBe(true);
    listOnly = false;
    expect((await maybeSweep())!.removed).toContain(ws);
    expect(git(prod, "for-each-ref", "--contains", sha, "--format=%(refname)")).toStartWith("refs/topics/archive/salvage/");
  });

  test("saved mode: the gate is asked under the lock, and what it keeps stays with its reason", async () => {
    const [mine, free] = [await checkout("topic:gate-kept"), await checkout("topic:gate-free")];
    const asked: string[] = [];
    let reported: unknown;
    const gate = {
      mode: () => "saved" as const, listOnly: () => false, savedOnly: () => true, begin: () => {},
      unsaved: async (f: { path: string }) => { asked.push(f.path); return f.path === mine ? "commit non pubblicati: 1" : null; },
      usesTrash: false,
      removePlain: async () => null,
      remove: async (f: { path: string; repo: string }) => { git(f.repo, "worktree", "remove", f.path); return null; },
      report: async (reasons?: unknown) => { reported = reasons; return {} as never; },
    };
    const r = await sweepNativeChatCheckouts({ root, liveSessionKeys: () => [], listOnly: gate.listOnly, gate });
    expect(asked).toEqual(expect.arrayContaining([mine, free]));
    expect(r.kept.find((k) => k.path === mine)?.reason).toBe("commit non pubblicati: 1");
    expect([existsSync(mine), existsSync(free)]).toEqual([true, false]);
    expect(reported).toMatchObject({ "commit non pubblicati: 1": 1 });
  });

  test("on list the removal itself refuses, whoever starts the sweep", async () => {
    const ws = await checkout("topic:midway");
    const r = await sweepNativeChatCheckouts({ root, liveSessionKeys: () => [], listOnly: () => true });
    expect(r.kept.find((k) => k.path === ws)?.reason).toBe("list-only");
    expect(existsSync(ws)).toBe(true);
  });

  test("the archive ref cannot be written: the checkout stays", async () => {
    const ws = await checkout("topic:refused", (w) => { lone(w); });
    const r = await sweepNativeChatCheckouts({
      root, liveSessionKeys: () => [], listOnly: () => false,
      git: async (cwd, args, opts) => args[0] === "update-ref" ? { code: 1, stdout: "", stderr: "read-only" } : defaultRunGit(cwd, args, opts),
    });
    expect(r.kept.find((k) => k.path === ws)?.reason).toContain("non archiviati");
    expect(existsSync(ws)).toBe(true);
  });
});
