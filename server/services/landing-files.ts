/**
 * The paths an automatic land would bring to main: what the merge carries, not
 * what the own-commit count remembers.
 *
 * `ownBranchFiles` (routes/tasks.ts) walks `listOwnCommits`, which leaves out
 * the commit the pruning writes to save a dirty worktree (`RESIDUE_SUBJECT`) and
 * every commit another local branch can reach. The merge brings both, so a
 * path-based verdict built on that walk can miss a file that lands. Here the
 * answer is the diff between the merge base with main and the tip: the files
 * whose content the merge adds, changes or removes, nothing left out.
 *
 * `tip` is the exact commit the land will merge (the card's delivery commit), so
 * the verdict is about the object that lands and not about a branch name that
 * can move under it. A branch name still works, for callers with no commit.
 *
 * `--no-renames` so a rename shows both paths; `null` = git could not answer,
 * and a land that does not know what it changes does not happen.
 */
import { defaultRunGit, type GitRunner } from "../../scripts/lib/git/own-commits";

const HEX_SHA = /^[0-9a-f]{7,64}$/i;

export async function landingFiles(
  repoPath: string,
  tip: string,
  opts: { mainRef?: string; runGit?: GitRunner } = {},
): Promise<string[] | null> {
  const run = opts.runGit ?? defaultRunGit;
  const mainRef = opts.mainRef ?? "main";
  const target = tip.trim();
  if (!target) return null;
  // `refs/heads/` so a branch named like a file cannot make the range ambiguous;
  // a commit is used as git resolves it (the full sha, even if given abbreviated).
  let end = `refs/heads/${target}`;
  if (HEX_SHA.test(target)) {
    const commit = await run(repoPath, ["rev-parse", "--verify", "--quiet", `${target}^{commit}`]);
    if (commit.code === 0 && commit.stdout.trim()) end = commit.stdout.trim();
  }
  // The base is the newer of the local main and origin's main. When the land goes
  // through a remote merge queue nobody advances the local main: on 12/12 it was
  // 203 commits behind, so every card carried those commits (158 files, 27 under
  // client/src) and the sight-ok gate held server-only cards in review for hours.
  // If the remote ref exists and the local main is its ancestor, the remote is the
  // base; a local main that is ahead or diverged (a machine landing locally) stays.
  // No fetch here: other watchers already keep origin/<mainRef> fresh.
  let base = `refs/heads/${mainRef}`;
  const remoteRef = `refs/remotes/origin/${mainRef}`;
  const remote = await run(repoPath, ["rev-parse", "--verify", "--quiet", `${remoteRef}^{commit}`]);
  if (remote.code === 0 && remote.stdout.trim()) {
    const behind = await run(repoPath, ["merge-base", "--is-ancestor", base, remoteRef]);
    if (behind.code === 0) base = remoteRef;
  }
  const res = await run(repoPath, ["diff", "--name-only", "--no-renames", "-z", `${base}...${end}`, "--"]);
  if (res.code !== 0) return null;
  return res.stdout.split("\0").filter((p) => p.length > 0);
}

/** What runs or configures the bar: a file named in any of these is part of the judge, not a test or a note. */
const JUDGE_PLACES = ["bunfig.toml", "scripts", "package.json", ".github"];

/**
 * The DATA the checks keep under `scripts/` (`*.json`: per-test durations for the
 * shards, the language and bloat baselines) is not the judge's configuration.
 * `test-unit-durations.json` names every test file in the repo, and the baselines
 * name most server files: read as "the judge names it", they made the whole repo
 * the judge. Measured on the server log of 12-18/11: 7 invisible deliveries
 * refused only because a data file named them (e8a0ce90, a single unit test,
 * named by the durations file). Renaming or editing a file such a list names does
 * not change what the check decides about any other file, so the lists are left
 * out; the scripts that read them are still the judge, and so is a list itself
 * when a delivery edits it: loosening a baseline is loosening the bar.
 */
const JUDGE_DATA_LEFT_OUT = [":(exclude)scripts/*.json"];
const JUDGE_DATA = /^scripts\/.*\.json$/;

/** Code is named without its extension in an import (`./helpers/time-slack`), a document with it. */
const withoutCodeExtension = (path: string): string => path.replace(/\.(tsx?|jsx?|mjs|cjs)$/, "");

/**
 * Which of `files` are NAMED, as of `commit`, by `bunfig.toml`, `scripts/`,
 * `package.json` or `.github/`. Such a file is loaded, run or read by the bar
 * itself: a test file that the preload imports changes what every run does, and a
 * document a CI script parses changes what that script says. Matching is by the
 * repo-relative path, extension left out for code (imports omit it), and errs
 * wide: a path that is only a prefix of a longer name counts as named.
 *
 * `null` = git could not answer, and a land that cannot tell does not happen.
 */
export async function referencedByTheJudge(
  repoPath: string,
  commit: string,
  files: readonly string[],
  opts: { runGit?: GitRunner } = {},
): Promise<string[] | null> {
  if (files.length === 0) return [];
  const run = opts.runGit ?? defaultRunGit;
  const resolved = await run(repoPath, ["rev-parse", "--verify", "--quiet", `${commit.trim()}^{commit}`]);
  const sha = resolved.stdout.trim();
  if (resolved.code !== 0 || !sha) return null;
  const named = new Set<string>(files.filter((f) => JUDGE_DATA.test(f)));
  const CHUNK = 40;
  for (let i = 0; i < files.length; i += CHUNK) {
    const chunk = files.slice(i, i + CHUNK);
    const args = ["grep", "-h", "-o", "-F", ...chunk.flatMap((f) => ["-e", withoutCodeExtension(f)]), sha, "--", ...JUDGE_PLACES, ...JUDGE_DATA_LEFT_OUT];
    const res = await run(repoPath, args);
    // 1 = no match anywhere in this chunk; anything else but 0 is a git that did not answer.
    if (res.code === 1) continue;
    if (res.code !== 0) return null;
    const hits = new Set(res.stdout.split("\n").map((l) => l.trim()).filter(Boolean));
    for (const f of chunk) if (hits.has(withoutCodeExtension(f))) named.add(f);
  }
  return files.filter((f) => named.has(f));
}
