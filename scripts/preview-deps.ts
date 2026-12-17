/**
 * Which dependency folders a checkout still needs before the preview can run.
 *
 * A worktree born by `git worktree add` has none, and the disk sweep
 * (`worktree-slim.ts`) removes them from delivered cards on purpose. The
 * preview server imports from the ROOT `node_modules` (`zod/mini`, ...), so
 * the root counts as much as `client/`. Module resolution climbs from the
 * worktree, never reaching the main checkout, so linking is not an option and
 * an install it is: bun clones from its global cache (clonefile), which costs
 * almost no disk, and it honours the branch's own lockfile.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

/** Directories (root first) that have a manifest but no installed dependencies. */
export function dirsMissingDeps(repoRoot: string): string[] {
  return [repoRoot, join(repoRoot, "client")].filter(
    (dir) => existsSync(join(dir, "package.json")) && !existsSync(join(dir, "node_modules")),
  );
}
