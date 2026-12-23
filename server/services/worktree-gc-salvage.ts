/**
 * WHAT ONLY THE FOLDER REMEMBERS, put under a ref before the folder goes.
 *
 * `git worktree remove` deletes the worktree's admin folder too, and with it the
 * only names of some commits: its HEAD reflog, the autostash of a rebase that
 * stopped, `refs/worktree/*`. No branch holds them, `git status` is clean, and
 * the next `git gc` drops them.
 *
 * One archive commit takes the lost tips as parents, so one ref keeps them all,
 * whatever the length of the reflog. Its message says where they come from.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { ownIgnoredAt } from "../lib/own-ignored-file";
import type { GitRunner } from "./own-commits";
import { ARCHIVE_REF_PREFIX, writeArchiveRef } from "./worktree-archive";
import { worktreeAdminDir } from "./worktree-owner";
import { hasInitializedSubmodules } from "./worktree-relocate";

/** Files of the admin folder that name commits on their own. */
const COMMIT_FILES = [
  "rebase-merge/autostash", "rebase-apply/autostash", "MERGE_AUTOSTASH", "rebase-merge/orig-head", "rebase-apply/orig-head",
  "ORIG_HEAD", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD",
];
const SHA = /\b(?:[0-9a-f]{64}|[0-9a-f]{40})\b/g;
/** Commits per git command: a long reflog must not outgrow the argument limit. */
const CHUNK = 400;

const chunks = <T>(all: readonly T[]): T[][] => Array.from({ length: Math.ceil(all.length / CHUNK) }, (_, i) => all.slice(i * CHUNK, (i + 1) * CHUNK));

/** Throws when a file is there and cannot be read: an unread reflog is not an empty one. */
async function commitsNamedBy(admin: string, repoPath: string, git: GitRunner): Promise<string[]> {
  const found = new Set<string>();
  const take = (text: string) => { for (const [sha] of text.matchAll(SHA)) if (!/^0+$/.test(sha)) found.add(sha); };
  const ask = async (args: string[]): Promise<void> => {
    const r = await git(repoPath, ["--git-dir", admin, ...args]);
    if (r.code !== 0) throw new Error(args[0]);
    take(r.stdout);
  };
  const log = join(admin, "logs", "HEAD");
  // The file holds old and new ids of every move; a message after the tab may quote anything.
  if (existsSync(log)) for (const line of readFileSync(log, "utf8").split("\n")) take(line.split("\t")[0]!);
  else await ask(["reflog", "show", "--format=%H", "HEAD"]);
  for (const name of COMMIT_FILES) if (existsSync(join(admin, name))) take(readFileSync(join(admin, name), "utf8"));
  await ask(["for-each-ref", "--format=%(objectname)", "refs/worktree", "refs/bisect", "refs/rewritten"]);
  return [...found];
}

/**
 * Archives the commits that would go with the folder. Null when nothing would be
 * lost any more, else why the folder must stay. Asked twice it writes once: what
 * the first ref holds is no longer lost.
 */
export async function salvageFolder(wt: { id: string; absPath: string }, repoPath: string, git: GitRunner): Promise<string | null> {
  const refused = (why: string) => `commit solo di questa cartella non archiviati: ${why}`;
  const admin = worktreeAdminDir(wt.absPath);
  // git lost the registration: reflog and private refs went with it, nothing is left to save.
  if (!admin || !existsSync(admin)) return null;
  try {
    const parentsOf = new Map<string, string[]>();
    for (const some of chunks(await commitsNamedBy(admin, repoPath, git))) {
      // `--ignore-missing`: an id git already dropped cannot be saved, and must not hold the folder for good.
      const r = await git(repoPath, ["rev-list", "--ignore-missing", "--parents", ...some, "--not", "--all"]);
      if (r.code !== 0) return refused("storia non leggibile");
      for (const line of r.stdout.split("\n")) {
        const [sha, ...parents] = line.trim().split(" ");
        if (sha) parentsOf.set(sha, parents);
      }
    }
    const inner = new Set([...parentsOf.values()].flat());
    const tips = [...parentsOf.keys()].filter((sha) => !inner.has(sha));
    if (tips.length === 0) return null;
    let head = "";
    for (const some of chunks(tips)) {
      const parents = [...(head ? [head] : []), ...some].flatMap((sha) => ["-p", sha]);
      const r = await git(repoPath, [
        "-c", "user.name=Topics", "-c", "user.email=topics@localhost", "commit-tree", `${some[0]}^{tree}`, ...parents,
        "-m", `Commits only the worktree ${wt.absPath} reached (reflog, autostash, private refs)`,
      ]);
      head = r.stdout.trim();
      if (r.code !== 0 || !head) return refused("commit di archivio non scritto");
    }
    return await writeArchiveRef(repoPath, `${ARCHIVE_REF_PREFIX}salvage/${wt.id}/${head.slice(0, 12)}`, head, git) ? null : refused("riferimento non scritto");
  } catch {
    return refused("storia non leggibile");
  }
}

/** `salvageFolder` for a checkout known only by its path: the ref carries the folder's name. */
export function salvageCheckout(absPath: string, repoPath: string, git: GitRunner): Promise<string | null> {
  return salvageFolder({ id: basename(absPath).replace(/[^A-Za-z0-9]+/g, "-"), absPath }, repoPath, git);
}

/** Row id -> why its last removal could not save its commits. The plan writes nothing, so it repeats this. */
const unsaved = new Map<string, string>();

/** `salvageFolder` for a row: the manager's `delete` calls it for every automatic removal, whoever asks. */
export async function salvageRow(wt: { id: string; absPath: string }, repoPath: string, git: GitRunner): Promise<string | null> {
  const why = await salvageFolder(wt, repoPath, git);
  if (why) unsaved.set(wt.id, why); else unsaved.delete(wt.id);
  return why;
}

type Folder = { id: string; absPath: string; projectId: string };

/** The questions the runner asks about what a folder alone holds. */
export function createOnlyCopyGuard(git: GitRunner, repoOf: (wt: Folder) => string | null) {
  return {
    refused: (id: string): string | null => unsaved.get(id) ?? null,
    /** What cannot be archived and keeps the folder: a submodule's own repository, an ignored file only it has. */
    keeps: async (wt: Folder): Promise<string | null> =>
      existsSync(wt.absPath) && await hasInitializedSubmodules(git, wt.absPath)
        ? "sottomodulo nella cartella: i suoi commit stanno solo lì"
        : ownIgnoredAt(wt.absPath, repoOf(wt)),
  };
}
