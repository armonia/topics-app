/**
 * A native chat bound to the production checkout works in a checkout of its own.
 *
 * Why: on 09/12 native turns whose project was topics-app ran in the very
 * checkout the server runs from, checked out card branches there, committed and
 * merged, and the server restarted on unmerged code. The guard in
 * `permissions.ts` refuses the branch move; this cures the caller, so the turn
 * never sits in production in the first place.
 *
 * The checkout is detached at origin/main under `_scratch/native-chat`, one per
 * session, reused across turns and restarts. Never swept at boot (a chat's work
 * may be in it): only `native-chat-sweep.ts` removes one, idle, clean and on a
 * remote branch, and the next turn makes it again here.
 *
 * Written size: a NEW chat first tries to TAKE OVER the checkout of a chat gone
 * quiet (`adoptIdleCheckout`) instead of writing ~157 MB of its own: 13-19 new
 * checkouts an hour on 19/12 were most of the GiB in `_scratch`. The takeover
 * uses the sweep's own guards (no live turn, clean, HEAD on a remote branch,
 * nothing claimed it), only with a shorter quiet time; the folder is moved to
 * the new chat's id and put at origin/main (only the files that differ are
 * written), so two chats never share a folder. The old chat, if it comes back,
 * gets a fresh checkout, exactly as after a sweep. Nothing to take: a full checkout, as before.
 *
 * A session's folder can be there WITHOUT being a checkout (a tool recreated it after a
 * removal). git then refuses `worktree add`, and `worktree move` puts the moved checkout
 * INSIDE it: every resume swallowed one more idle checkout of another chat. So the folder
 * is freed first (`freeTakenPath`, nothing deleted) and nothing is ever moved onto an
 * existing path.
 */
import { existsSync, realpathSync } from "node:fs";
import { readdir, rename, rmdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { ensureScratchDir, scratchId } from "../../services/worktree-scratch";
import { spawnBounded } from "../../../scripts/lib/git/bounded-spawn";
import { claimNativeChat, isNativeChatLive, lastNativeChatClaim, withNativeChatLock } from "../../services/native-chat-lock";
import { reasonToKeep } from "../../services/native-chat-sweep";
import { defaultRunGit } from "../../../scripts/lib/git/own-commits";
import { worktreeRepoOf } from "../../lib/worktree-discard";
import { addDetachedWorktree } from "../../services/worktree-add";

export type IsolationGit = (cwd: string, args: string[]) => Promise<{ code: number; stdout?: string; stderr: string }>;

const defaultGit: IsolationGit = async (cwd, args) => {
  const p = spawnBounded(["git", "-C", cwd, ...args], { cwd, stdout: "pipe", stderr: "pipe", timeoutMs: 120_000 });
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: (await p.exited) ?? 1, stdout, stderr };
};

/** A checkout quiet for this long may be taken over by a new chat (the sweep waits 12 h before removing). */
export const NATIVE_CHAT_ADOPT_IDLE_MS = 30 * 60_000;
/** Checkouts judged per new chat at most: each judgement walks the tree and runs git. */
const ADOPT_MAX_JUDGED = 6;

/**
 * Moves an idle, clean checkout of another chat to `path` and puts it at `ref`.
 * True when `path` is now a checkout of the new chat; false (nothing changed) otherwise.
 */
async function adoptIdleCheckout(path: string, productionRoot: string, git: IsolationGit, now: number): Promise<boolean> {
  const parent = join(path, "..");
  let names: string[];
  try { names = await readdir(parent); } catch { return false; }
  const own = path.split("/").pop();
  const since = now - NATIVE_CHAT_ADOPT_IDLE_MS;
  const refreshed = new Map<string, Promise<boolean>>();
  let judged = 0;
  for (const name of names) {
    if (name === own || judged >= ADOPT_MAX_JUDGED) continue;
    const from = join(parent, name);
    if (!existsSync(join(from, ".git"))) continue;
    if (isNativeChatLive(name) || lastNativeChatClaim(name) > since) continue;
    const repo = worktreeRepoOf(from);
    if (!repo || !same(repo, productionRoot)) continue;
    judged++;
    if (await reasonToKeep(defaultRunGit, from, since, repo, refreshed)) continue;
    // Judging took seconds: decide again under the candidate's lock, as the sweep does.
    const taken = await withNativeChatLock(name, async () => {
      if (isNativeChatLive(name) || lastNativeChatClaim(name) > since) return false;
      // Onto an existing folder git would move the checkout INSIDE it.
      if (existsSync(path)) return false;
      if ((await git(repo, ["worktree", "move", from, path])).code !== 0) return false;
      for (const ref of ["origin/main", "main"]) {
        if ((await git(path, ["checkout", "-q", "--detach", ref])).code === 0) return true;
      }
      // Could not be put at main: give the folder back untouched.
      await git(repo, ["worktree", "move", path, from]);
      return false;
    });
    if (taken) return true;
  }
  return false;
}

/** A folder name the chat checkouts use (`scratchId`). */
const CHECKOUT_ID = /^[0-9a-f]{16}$/;

/** The first `{path}.aside-{n}` nothing sits at. */
function asidePath(path: string): string {
  let n = 1;
  while (existsSync(`${path}.aside-${n}`)) n++;
  return `${path}.aside-${n}`;
}

/** The checkouts directly inside `dir`. */
async function worktreesInside(dir: string): Promise<{ name: string; repo: string }[]> {
  let names: string[];
  try { names = await readdir(dir); } catch { return []; }
  return names.flatMap((name) => {
    const repo = worktreeRepoOf(join(dir, name));
    return repo ? [{ name, repo }] : [];
  });
}

/**
 * Frees `path`, which holds something that is not a checkout. Nothing is deleted:
 * a chat checkout moved in by mistake goes back to its own folder (or beside it,
 * if that was made again), with its uncommitted work; what is left is renamed
 * aside, and the registrations of any checkout still in it are repaired.
 */
async function freeTakenPath(path: string, git: IsolationGit): Promise<void> {
  if (!existsSync(path)) return;
  for (const { name, repo } of await worktreesInside(path)) {
    if (!CHECKOUT_ID.test(name) || name === basename(path)) continue;
    await withNativeChatLock(name, async () => {
      const home = join(dirname(path), name);
      // A refusal (a locked worktree) leaves it inside: it then goes aside with the folder.
      await git(repo, ["worktree", "move", join(path, name), existsSync(home) ? asidePath(home) : home]);
    });
  }
  try { await rmdir(path); return; } catch { /* not empty */ }
  const aside = asidePath(path);
  await rename(path, aside);
  for (const { name, repo } of await worktreesInside(aside)) await git(repo, ["worktree", "repair", join(aside, name)]);
}

function same(a: string, b: string): boolean {
  try { return realpathSync(a) === realpathSync(b); } catch { return false; }
}

/** Where a session bound to the production checkout works; null when `workspace` is not the production checkout. */
export function isolatedPathFor(workspace: string | null, sessionKey: string, productionRoot: string | undefined, root?: string): string | null {
  if (!workspace || !productionRoot || !same(workspace, productionRoot)) return null;
  return join(ensureScratchDir("native-chat", root), scratchId(sessionKey));
}

/**
 * The folder a native session works in: its own checkout when it is bound to
 * production, EVEN BEFORE that checkout exists (a tool run there then fails on
 * a missing folder instead of landing in production), else `bound`.
 */
export function sessionWorkspace(bound: string | null, sessionKey: string, productionRoot: string | undefined, root?: string): string | null {
  return isolatedPathFor(bound, sessionKey, productionRoot, root) ?? bound;
}

/**
 * The folder the session must work in: `workspace` itself, or its own checkout
 * when `workspace` is the production one (made here if missing). Throws with a
 * readable reason when that checkout cannot be made: a turn in production is
 * exactly what this exists to stop.
 */
export async function ensureIsolatedWorkspace(
  workspace: string | null,
  sessionKey: string,
  productionRoot: string | undefined,
  opts: { root?: string; git?: IsolationGit } = {},
): Promise<string | null> {
  const path = isolatedPathFor(workspace, sessionKey, productionRoot, opts.root);
  if (!path) return workspace;
  // Under the sweep's lock: a removal in progress finishes first, then the checkout is made again;
  // the claim tells a sweep already judging this checkout to leave it.
  const id = scratchId(sessionKey);
  return withNativeChatLock(id, async () => {
    claimNativeChat(id);
    if (existsSync(join(path, ".git"))) return path;
    const git = opts.git ?? defaultGit;
    // An injected git stands for all of git: the birth goes through it too.
    const birth = opts.git ? null : undefined;
    await freeTakenPath(path, git);
    if (await adoptIdleCheckout(path, productionRoot!, git, Date.now()).catch(() => false)) return path;
    let r = await addDetachedWorktree(git, productionRoot!, path, "origin/main", birth);
    if (r.code !== 0) r = await addDetachedWorktree(git, productionRoot!, path, "main", birth);
    if (r.code !== 0) {
      throw new Error(`This chat's project is the checkout the Topics server runs from, and its own checkout could not be made at ${path}: ${r.stderr.trim()}`);
    }
    return path;
  });
}
