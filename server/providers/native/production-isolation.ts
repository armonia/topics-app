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
 * Written size: the checkout is SPARSE. A chat works on the app's code, not on
 * the desktop shell, landing site, deploy files or visual suites, bytes written
 * for every new chat (13-19 checkouts an hour of 157 MB each on 19/12). The folders left out are still in
 * git: `git sparse-checkout disable` in the checkout materializes everything, and
 * local files are never touched (sparse only skips tracked paths). `openspec/`,
 * `tests/e2e/` and `.github/` stay written: a chat adds files there (specs, E2E)
 * and `git add` refuses a new path outside a sparse definition.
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

/** Tracked paths a native chat does not need written to disk; gitignore-style, after the leading "/*". */
export const NATIVE_CHAT_SPARSE_EXCLUDES = [
  "/desktop-tauri/", "/landing/", "/services/", "/deploy/", "/tools/", "/bench/",
  "/spike/", "/performance/",
  "/tests/visual/", "/tests/tauri-shell/", "/tests/voice/",
  "/client/public-ui/", "/client/public/changelog.json", "/CHANGELOG.md",
] as const;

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
    const sparse = ["sparse-checkout", "set", "--no-cone", "/*", ...NATIVE_CHAT_SPARSE_EXCLUDES.map((e) => `!${e}`)];
    const make = async (ref: string) => {
      // Empty index first, sparse rules next, files last: only the wanted paths are ever written.
      let res = await git(productionRoot!, ["worktree", "add", "--detach", "--no-checkout", path, ref]);
      if (res.code === 0) res = await git(path, sparse);
      if (res.code === 0) res = await git(path, ["checkout", "-q", "HEAD"]);
      if (res.code !== 0) await git(productionRoot!, ["worktree", "remove", "--force", path]);
      return res;
    };
    let r = await make("origin/main");
    if (r.code !== 0) r = await make("main");
    if (r.code !== 0) {
      throw new Error(`This chat's project is the checkout the Topics server runs from, and its own checkout could not be made at ${path}: ${r.stderr.trim()}`);
    }
    return path;
  });
}
