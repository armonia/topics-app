/**
 * Whether a delivery that looks "outside main" by ancestry is on main anyway,
 * under a different commit entirely.
 *
 * `landedMerge` (task-diff-range.ts) already catches the land's own
 * `--no-ff` merge, `merge task <id>`. It misses three other shapes that leave
 * no such merge at all:
 *
 *   a) a squash (GitHub "squash and merge", or this board's own squash land)
 *      whose single commit carries the card's tag in its subject — the same
 *      tag a pull request title gets (`cardTag`, ci-supersede.ts);
 *   b) a squash whose subject names the branch instead of the card;
 *   c) somebody else's card landed the SAME work first, under its own name —
 *      the content is on main, just not attributed to this card at all.
 *
 * (a) and (b) are read off the commit message, free. (c) is read off the
 * CONTENT: a commit's diff with its blob ids and hunk line numbers stripped
 * (`normalizePatch`, task-automerge.ts — the in-process `git patch-id`) is the
 * same whether git replayed it byte-for-byte or a human re-typed it under
 * another card. This only RETIRES a verdict that content-line matching
 * already made ("fuori", or "superato" by a commit that turns out to BE that // allow-italian: literal esito values
 * other card's landing); it never raises one of its own, so a genuine debt is
 * never waved through by a coincidence of wording.
 */
import { cardTag } from "./ci-supersede";
import { defaultRunGit, type GitRunner } from "../../scripts/lib/git/own-commits";
import { normalizePatch } from "./task-automerge";

/** How far back to compare PATCH content on the files the card touched: the cost of `patchFingerprint` per commit, paid only when (a)/(b) found nothing. */
const PATCH_WINDOW = 60;

function lines(out: string): string[] {
  return out.split("\n").map((s) => s.trim()).filter((s) => s.length > 0);
}

async function filesOf(repoPath: string, commit: string, run: GitRunner): Promise<string[]> {
  const r = await run(repoPath, ["show", "--format=", "--name-only", "--no-color", commit]);
  return r.code === 0 ? lines(r.stdout) : [];
}

/** Same idea as `patchFingerprint` in task-automerge.ts, duplicated instead of exported there to keep this module's one import from it to `normalizePatch` alone. */
async function fingerprintOf(repoPath: string, commit: string, run: GitRunner): Promise<string | null> {
  const r = await run(repoPath, ["show", "--format=", "--no-color", "--no-ext-diff", commit]);
  return r.code === 0 ? normalizePatch(r.stdout) : null;
}

export interface SquashLandedInput {
  taskId: string;
  branchName: string | null;
  /** The card's own commits — a live branch's own list, or just `[deliveryCommit]` once the branch is gone. */
  ownCommits: string[];
}

export interface SquashLandedOptions {
  mainRef?: string;
  runGit?: GitRunner;
}

export async function squashLandedOnMain(
  repoPath: string,
  input: SquashLandedInput,
  opts: SquashLandedOptions = {},
): Promise<boolean> {
  const run = opts.runGit ?? defaultRunGit;
  const mainRef = opts.mainRef ?? "main";
  const own = input.ownCommits.map((c) => c.trim()).filter(Boolean);
  if (own.length === 0) return false;

  // (a) / (b): the commit message names this exact delivery.
  // Whole history, not a window: main moves on by thousands of commits and the
  // subject naming the card would fall out of any fixed one. `--grep` is cheap.
  const tag = cardTag(input.taskId);
  const branch = input.branchName?.trim();
  for (const needle of [tag, ...(branch ? [branch] : [])]) {
    const hit = await run(repoPath, ["log", mainRef, "-n", "1", "-F", "--grep", needle, "--format=%H"]);
    if (hit.code === 0 && hit.stdout.trim()) return true;
  }

  // (c): the same patch, under another card's name.
  const files = new Set<string>();
  for (const c of own) for (const f of await filesOf(repoPath, c, run)) files.add(f);
  if (files.size === 0) return false;
  const since = await run(repoPath, ["log", mainRef, "-n", String(PATCH_WINDOW), "--format=%H", "--", ...files]);
  if (since.code !== 0) return false;
  const mainShas = lines(since.stdout);
  if (mainShas.length === 0) return false;

  const mainFingerprints = new Set<string>();
  for (const sha of mainShas) {
    const fp = await fingerprintOf(repoPath, sha, run);
    if (fp) mainFingerprints.add(fp);
  }
  if (mainFingerprints.size === 0) return false;

  // EVERY own commit must find its match: a card that squashed part of its
  // work elsewhere and wrote the rest itself still owes that rest.
  for (const c of own) {
    const fp = await fingerprintOf(repoPath, c, run);
    if (!fp || !mainFingerprints.has(fp)) return false;
  }
  return true;
}
