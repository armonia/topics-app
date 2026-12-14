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
 */
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { ensureScratchDir, scratchId } from "../../services/worktree-scratch";
import { spawnBounded } from "../../lib/bounded-spawn";
import { claimNativeChat, withNativeChatLock } from "../../services/native-chat-lock";

export type IsolationGit = (cwd: string, args: string[]) => Promise<{ code: number; stderr: string }>;

const defaultGit: IsolationGit = async (cwd, args) => {
  const p = spawnBounded(["git", "-C", cwd, ...args], { cwd, stdout: "ignore", stderr: "pipe", timeoutMs: 120_000 });
  const stderr = await new Response(p.stderr).text();
  return { code: (await p.exited) ?? 1, stderr };
};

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
    let r = await git(productionRoot!, ["worktree", "add", "--detach", path, "origin/main"]);
    if (r.code !== 0) r = await git(productionRoot!, ["worktree", "add", "--detach", path, "main"]);
    if (r.code !== 0) {
      throw new Error(`This chat's project is the checkout the Topics server runs from, and its own checkout could not be made at ${path}: ${r.stderr.trim()}`);
    }
    return path;
  });
}
