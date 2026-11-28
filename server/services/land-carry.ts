/**
 * LAND INTO A LIVE CHECKOUT THAT HOLDS UNCOMMITTED WORK, without a hand stash.
 *
 * Card 31697680: an agent's home with 5 staged files refused the land twice, and
 * the way out was `git stash` by hand. The stash is ONE stack shared by every
 * worktree and every session, so a stash taken for one land can be popped, or
 * dropped, by another. Nothing here touches it.
 *
 * What replaces it, in two steps:
 *  1. `photographWork`: the live work (staged, modified, untracked) becomes a
 *     commit under `refs/topics/land-carry/<task>-<ms>`, built on a COPY of the
 *     index so neither the index nor the working tree is touched.
 *  2. The caller builds the merge in a throwaway worktree, and `advanceLiveCheckout`
 *     moves the live folder to it with `merge --ff-only`: git keeps in stage and
 *     modified every file the merge does not touch. A file the merge touches AND
 *     the live folder changed is merged three-way (`git merge-file`); if that
 *     conflicts, nothing is moved and the land stops with its own code.
 */
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface CarryGitResult { code: number; stdout: string; stderr?: string }
/** A git runner, same shape as `GitRunner` (own-commits.ts): `opts.env` is merged over the environment of the call. */
export type CarryGit = (cwd: string, args: string[], opts?: { env?: Record<string, string> }) => Promise<CarryGitResult>;

export const LAND_CARRY_PREFIX = "refs/topics/land-carry/";
/** How long a photo is kept: the work in it was either landed with its owner or recovered by then. */
export const LAND_CARRY_RETENTION_DAYS = 14;

/** NUL-separated names, as `-z` prints them (no quoting of odd paths). */
const names = (out: string): string[] => out.split("\0").filter(Boolean);

/**
 * Commits the uncommitted work of `cwd` under `refs/topics/land-carry/`.
 * Returns the ref name, or `null` when any step failed: the caller refuses the
 * land, since work it cannot photograph is work it must not move.
 */
export async function photographWork(git: CarryGit, cwd: string, taskId: string, now: number = Date.now()): Promise<string | null> {
  const dir = mkdtempSync(join(tmpdir(), "land-carry-"));
  try {
    const gitDir = await git(cwd, ["rev-parse", "--absolute-git-dir"]);
    if (gitDir.code !== 0 || !gitDir.stdout.trim()) return null;
    const index = join(dir, "index");
    // A copy keeps the stat cache, so `add -A` only rereads what changed.
    copyFileSync(join(gitDir.stdout.trim(), "index"), index);
    const withIndex = { env: { GIT_INDEX_FILE: index } };
    if ((await git(cwd, ["add", "-A"], withIndex)).code !== 0) return null;
    const tree = await git(cwd, ["write-tree"], withIndex);
    if (tree.code !== 0 || !tree.stdout.trim()) return null;
    const commit = await git(cwd, ["commit-tree", tree.stdout.trim(), "-p", "HEAD", "-m", "land carry: uncommitted work before a land"]);
    if (commit.code !== 0 || !commit.stdout.trim()) return null;
    const ref = `${LAND_CARRY_PREFIX}${taskId.replace(/[^A-Za-z0-9._-]/g, "-")}-${now}`;
    const set = await git(cwd, ["update-ref", ref, commit.stdout.trim()]);
    return set.code === 0 ? ref : null;
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export type AdvanceResult =
  | { ok: true; kept?: string[] }
  | { ok: false; code: "dirty-overlap" | "untracked-collision" | "dirty-checkout"; files: string[]; detail: string };

/**
 * Moves the live checkout (on the default branch) to `target`, a commit that
 * descends from its HEAD, keeping its uncommitted work.
 */
export async function advanceLiveCheckout(git: CarryGit, cwd: string, target: string): Promise<AdvanceResult> {
  const changed = names((await git(cwd, ["diff", "--name-only", "-z", "--no-renames", "HEAD", target])).stdout);
  const untracked = new Set(names((await git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"])).stdout));
  const collision = changed.filter((f) => untracked.has(f));
  if (collision.length > 0) return { ok: false, code: "untracked-collision", files: collision, detail: "" };

  const staged = new Set(names((await git(cwd, ["diff", "--cached", "--name-only", "-z"])).stdout));
  const modified = names((await git(cwd, ["diff", "--name-only", "-z"])).stdout);
  const overlap = [...new Set([...staged, ...modified])].filter((f) => changed.includes(f));
  // Staged AND edited again: the index holds a version the working tree does not, and resetting
  // the file to HEAD below would drop it (the photo keeps the working tree only). Not merged blind.
  const partial = overlap.filter((f) => staged.has(f) && modified.includes(f));
  if (partial.length > 0) return { ok: false, code: "dirty-overlap", files: partial, detail: "" };

  const fastForward = () => git(cwd, ["merge", "--ff-only", target]);
  if (overlap.length === 0) {
    const ff = await fastForward();
    return ff.code === 0 ? { ok: true } : { ok: false, code: "dirty-checkout", files: [], detail: (ff.stderr || ff.stdout).trim().slice(-200) };
  }

  // The same file changed on both sides: merge each one three-way, on copies.
  const dir = mkdtempSync(join(tmpdir(), "land-carry-merge-"));
  try {
    const live = new Map<string, string>();
    const merged = new Map<string, string>();
    const conflicts: string[] = [];
    for (const [i, f] of overlap.entries()) {
      try {
        const mine = readFileSync(join(cwd, f), "utf8");
        const base = await git(cwd, ["show", `HEAD:${f}`]);
        const theirs = await git(cwd, ["show", `${target}:${f}`]);
        // A file that does not exist on one side, or is not plain UTF-8 text, is not merged blind.
        if (base.code !== 0 || theirs.code !== 0 || [mine, base.stdout, theirs.stdout].some((t) => t.includes("�"))) { conflicts.push(f); continue; }
        const [a, b, c] = [join(dir, `${i}.mine`), join(dir, `${i}.base`), join(dir, `${i}.theirs`)];
        writeFileSync(a, mine); writeFileSync(b, base.stdout); writeFileSync(c, theirs.stdout);
        // Merges INTO the first file: the live copy itself is never written here.
        if ((await git(dir, ["merge-file", a, b, c])).code !== 0) { conflicts.push(f); continue; }
        live.set(f, mine);
        merged.set(f, readFileSync(a, "utf8"));
      } catch {
        conflicts.push(f);
      }
    }
    if (conflicts.length > 0) return { ok: false, code: "dirty-overlap", files: conflicts, detail: "" };
    // The live folder is an agent's home: someone may have written a file since it was read above.
    // Read again right before resetting it, so no write newer than `mine` is overwritten.
    const touched = overlap.filter((f) => readFileSync(join(cwd, f), "utf8") !== live.get(f));
    if (touched.length > 0) return { ok: false, code: "dirty-overlap", files: touched, detail: "il file è cambiato mentre il land lo fondeva" };

    // Put the overlapping files back to HEAD so the fast-forward is allowed, then lay the merged text back.
    // The live text is in the photo and in `live`: a failure below restores it.
    const restore = async () => {
      for (const [f, text] of live) {
        writeFileSync(join(cwd, f), text);
        if (staged.has(f)) await git(cwd, ["add", "--", f]);
      }
    };
    if ((await git(cwd, ["checkout", "HEAD", "--", ...overlap])).code !== 0) {
      await restore();
      return { ok: false, code: "dirty-checkout", files: overlap, detail: "git non ha rimesso a posto i file da fondere" };
    }
    const ff = await fastForward();
    if (ff.code !== 0) {
      await restore();
      return { ok: false, code: "dirty-checkout", files: overlap, detail: (ff.stderr || ff.stdout).trim().slice(-200) };
    }
    // A file someone wrote during the fast-forward is theirs: it stays, and the merged text of it
    // is not laid over it. The live text before the land is in the photo either way.
    const rewritten: string[] = [];
    for (const [f, text] of merged) {
      const now = await git(cwd, ["show", `${target}:${f}`]);
      if (now.code !== 0 || readFileSync(join(cwd, f), "utf8") !== now.stdout) { rewritten.push(f); continue; }
      writeFileSync(join(cwd, f), text);
      if (staged.has(f)) await git(cwd, ["add", "--", f]);
    }
    // The land itself is done (HEAD moved): `kept` only tells the caller which live edits now live in the photo alone.
    return rewritten.length > 0 ? { ok: true, kept: rewritten } : { ok: true };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Drops the photos older than the retention. Returns the dropped refs, or
 * `null` when the refs could not be read (then nothing was touched).
 */
export async function pruneLandCarryRefs(
  git: CarryGit, repoPath: string, now: number = Date.now(), retentionDays: number = LAND_CARRY_RETENTION_DAYS,
): Promise<string[] | null> {
  const list = await git(repoPath, ["for-each-ref", "--format=%(refname)%09%(objectname)%09%(creatordate:unix)", LAND_CARRY_PREFIX]);
  if (list.code !== 0) return null;
  const dropped: string[] = [];
  for (const line of list.stdout.split("\n").filter(Boolean)) {
    const [ref, sha, unix] = line.split("\t");
    const at = Number(unix) * 1000;
    if (!ref || !sha || !Number.isFinite(at) || now - at <= retentionDays * 86_400_000) continue;
    // `-d <ref> <sha>`: the sha guards a ref that moved between the read and the write.
    if ((await git(repoPath, ["update-ref", "-d", ref, sha])).code === 0) dropped.push(ref);
  }
  return dropped;
}
