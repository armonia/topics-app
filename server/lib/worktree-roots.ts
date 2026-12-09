import { execFile } from "child_process";
import { promisify } from "util";
import { basename, dirname } from "path";

// path -> main checkout of its repo, or null when it is not a linked worktree.
// A path's git layout rarely changes, so one lookup per process is enough.
const execFileAsync = promisify(execFile);
const rootCache = new Map<string, string | null>();

async function mainCheckoutOf(path: string): Promise<string | null> {
  const cached = rootCache.get(path);
  if (cached !== undefined) return cached;
  let root: string | null = null;
  try {
    const { stdout } = await execFileAsync("git", ["-C", path, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
      encoding: "utf8",
      timeout: 2000,
    });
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
  const mains = await Promise.all(unique.map(mainCheckoutOf));
  unique.forEach((p, i) => {
    const main = mains[i];
    if (main && knownProjects.has(main)) out[p] = main;
  });
  return out;
}
