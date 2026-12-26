import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

/** The branch checked out in a folder, also in a worktree, where `.git` is a file. Null when there is none. */
export function checkedOutBranch(cwd: string): string | null {
  try {
    const dotGit = join(cwd, ".git");
    const gitDir = statSync(dotGit).isDirectory()
      ? dotGit
      : resolve(cwd, readFileSync(dotGit, "utf8").replace(/^gitdir:\s*/, "").trim());
    return /^ref: refs\/heads\/(\S+)\s*$/.exec(readFileSync(join(gitDir, "HEAD"), "utf8"))?.[1] ?? null;
  } catch {
    return null;
  }
}
