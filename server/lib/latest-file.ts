/**
 * The file of a project a person changed last: what the new tab offers to
 * resume (NEWTAB-ARC-01). Lockfiles are written by tools, not by hand, and
 * would win after every install.
 */
import { stat } from "fs/promises";
import { join } from "path";
import type { LatestFile } from "../../shared/latest-file";

const WRITTEN_BY_TOOLS = /(^|\/)(bun\.lockb?|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|composer\.lock|[^/]+\.(log|tsbuildinfo))$/;
/** Reads in flight at once: enough to be quick, few enough to leave the disk to the rest. */
const BATCH = 64;

export async function latestFile(root: string, files: readonly string[]): Promise<LatestFile | null> {
  const own = files.filter((path) => !WRITTEN_BY_TOOLS.test(path));
  let latest: LatestFile | null = null;
  for (let i = 0; i < own.length; i += BATCH) {
    const times = await Promise.all(own.slice(i, i + BATCH).map(async (path) => {
      // Gone between the walk and here: it is not the last one.
      try { return { path, at: (await stat(join(root, path))).mtimeMs }; } catch { return null; }
    }));
    for (const t of times) if (t && (!latest || t.at > latest.at)) latest = t;
  }
  return latest;
}
