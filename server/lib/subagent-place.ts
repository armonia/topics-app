/**
 * Where a native sub-agent lives: which folders may be its home, and where it
 * stands when its parent names one that may not. Pure but for the reads of git's
 * own files.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { Topic } from "../types";

/**
 * A folder a native child may call home: a project Topics knows, a folder
 * inside one, or a git worktree checked out from one. The first two are
 * already inside the file routes; a worktree is the same repository in another
 * checkout. Anything else (`~/Projects`, `~`, `/tmp`) stays out, and its child
 * on the CLI: that is the fence `nativeChildPlace` keeps.
 *
 * Before this only an exact project path passed, and the agents' children went
 * to the CLI in their worktrees: a third of the week's spawns (08/11), all in
 * repositories Topics knew.
 */
export function placeableUnderKnownProject(
  dir: string,
  isProject: (path: string) => boolean,
  gitCommonDir: (dir: string) => string | null = readGitCommonDir,
): boolean {
  if (!isAbsolute(dir)) return false;
  const abs = resolve(dir);
  for (let cur = abs; ;) {
    if (isProject(cur)) return true;
    const up = dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  const common = gitCommonDir(abs);
  return !!common && basename(common) === ".git" && isProject(dirname(common));
}

/**
 * The repository's shared `.git` of a checkout (absolute), or null. Read from
 * the files git itself writes, no process: a worktree's `.git` is a file that
 * names its folder under the repository (`gitdir: …/.git/worktrees/<name>`),
 * and that folder's `commondir` names the shared `.git`. A spawn of `git` here
 * would block the server on every `spawn_agent`.
 */
function readGitCommonDir(dir: string): string | null {
  try {
    for (let cur = dir; ;) {
      const dotGit = join(cur, ".git");
      if (existsSync(dotGit)) {
        if (statSync(dotGit).isDirectory()) return dotGit;
        const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
        if (!m) return null;
        const gitDir = resolve(cur, m[1]!.trim());
        const common = join(gitDir, "commondir");
        return existsSync(common) ? resolve(gitDir, readFileSync(common, "utf8").trim()) : gitDir;
      }
      const up = dirname(cur);
      if (up === cur) return null;
      cur = up;
    }
  } catch {
    return null;
  }
}

/**
 * Where a native child lives: its chat's project (and worktree). The engine
 * works in the chat's project, not in any folder, and a `projectPath` widens
 * the file routes to that folder: so a `cwd` that is not a known project, a
 * folder inside one or a worktree of one (`knownProject`, built on
 * `placeableUnderKnownProject`) never becomes a native child's project.
 *
 * Such a child still runs on the engine (15/11: 58 children in two weeks went
 * to a Claude CLI nobody asked for, ~300 MB each, only because the parent
 * named a folder like `~/Projects` or a docs subfolder): it stands where its
 * parent stands, or in no project, and `outsideCwd` tells it which folder the
 * parent meant, to be reached with absolute paths.
 */
export function nativeChildPlace(input: {
  explicitCwd: string | null;
  parentTopic: Pick<Topic, "projectPath" | "worktreeId"> | null;
  parentCwd: string | null;
  knownProject: (path: string) => boolean;
}): { ok: true; projectPath: string | null; worktreeId: string | null; outsideCwd?: string } {
  const { explicitCwd, parentTopic, parentCwd, knownProject } = input;
  const parentPlace = parentTopic
    ? { projectPath: parentTopic.projectPath ?? null, worktreeId: parentTopic.worktreeId ?? null }
    : parentCwd && knownProject(parentCwd) ? { projectPath: parentCwd, worktreeId: null } : { projectPath: null, worktreeId: null };
  if (explicitCwd) {
    if (explicitCwd === parentTopic?.projectPath || knownProject(explicitCwd)) return { ok: true, projectPath: explicitCwd, worktreeId: null };
    return { ok: true, ...parentPlace, outsideCwd: explicitCwd };
  }
  if (!parentTopic && parentCwd && !knownProject(parentCwd)) return { ok: true, ...parentPlace, outsideCwd: parentCwd };
  return { ok: true, ...parentPlace };
}

/** The line a child placed outside its folder reads before its task. */
export function outsideCwdPreamble(cwd: string): string {
  return `Your parent asked you to work in ${cwd}. That folder is not a Topics project, so it is not your workspace: reach it with absolute paths, and \`cd ${cwd}\` at the start of each bash command.\n\n`;
}
