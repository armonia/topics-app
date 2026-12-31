import { basename, dirname } from "path";
import { runBounded } from "../../scripts/lib/git/bounded-spawn";
import { mapLimit } from "./map-limit";

/** Most `git rev-parse` spawns in flight at once: one per topic path, all cold after a restart. */
const ROOTS_CONCURRENCY = 4;

// path -> main checkout of its repo, or null when it is not a linked worktree.
// A path's git layout rarely changes, so one lookup per process is enough.
const rootCache = new Map<string, string | null>();

async function mainCheckoutOf(path: string): Promise<string | null> {
  const cached = rootCache.get(path);
  if (cached !== undefined) return cached;
  let root: string | null = null;
  try {
    const res = await runBounded(["git", "-C", path, "rev-parse", "--path-format=absolute", "--git-common-dir"], { timeoutMs: 2000 });
    if (res.exitCode !== 0) throw new Error("not a git folder");
    const stdout = res.stdout;
    const common = stdout.trim();
    if (basename(common) === ".git") {
      const main = dirname(common);
      root = main === path ? null : main;
    }
  } catch { /* not a git folder or git missing: nothing to group */ }
  rootCache.set(path, root);
  return root;
}

/**
 * Linked worktree path -> the registered project it belongs to. Only worktrees
 * whose main checkout is among `knownProjects` are mapped: an unregistered repo
 * keeps its own row. Async so the list route never blocks on git; callers
 * pass the registered projects plus the topics' own paths as `knownProjects`,
 * since a main checkout that already has chats is shown as a project anyway.
 */
export async function worktreeRootsFor(paths: Iterable<string>, knownProjects: ReadonlySet<string>): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const unique = [...new Set(paths)];
  const mains = await mapLimit(unique, ROOTS_CONCURRENCY, mainCheckoutOf);
  unique.forEach((p, i) => {
    const main = mains[i];
    if (main && knownProjects.has(main)) out[p] = main;
  });
  return out;
}
