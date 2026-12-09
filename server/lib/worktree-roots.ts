import { execFileSync } from "child_process";
import { basename, dirname } from "path";

// path -> main checkout of its repo, or null when it is not a linked worktree.
// A path's git layout rarely changes, so one lookup per process is enough.
const rootCache = new Map<string, string | null>();

function mainCheckoutOf(path: string): string | null {
  const cached = rootCache.get(path);
  if (cached !== undefined) return cached;
  let root: string | null = null;
  try {
    const common = execFileSync("git", ["-C", path, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).trim();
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
 * keeps its own row.
 */
export function worktreeRootsFor(paths: Iterable<string>, knownProjects: ReadonlySet<string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of new Set(paths)) {
    const main = mainCheckoutOf(p);
    if (main && knownProjects.has(main)) out[p] = main;
  }
  return out;
}
