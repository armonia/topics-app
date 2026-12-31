/**
 * A CARD'S OWN BRANCH, ON ORIGIN BEFORE THE CARD LEAVES THIS MACHINE.
 *
 * A card sent back after a review already has a branch here: the one it
 * delivered on (`tasks.delivery_branch`, e.g. `topics/endless-calf`), kept as
 * `tasks.prior_branch` when going back to the queue clears the delivery
 * snapshot (`carriedBranch`). Run on another machine
 * (a paired node, Cloud Claude) it must start FROM that branch, and the other
 * machine only sees what origin has. On 30/10/2026 df5fd8c5 moved to the cloud
 * restarted from main without the three commits of its branch, and its delivery
 * conflicted with them on five files at the land.
 *
 * So the branch is pushed first, plainly (forced only by `publishRedoneBranch`): a branch origin already
 * has at the same tip is a no-op, one this checkout is ahead on is
 * fast-forwarded, one origin is ahead on is already there (`originContains`),
 * one that diverged is refused, and the card stays here.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SPAWN_TIMEOUT } from "../../scripts/lib/git/bounded-spawn";
import { runGit } from "../../scripts/lib/git/run-git";
import type { GitRunner } from "../../scripts/lib/git/own-commits";

/**
 * The branch a card's next run starts from: its live delivery branch, or the
 * one it had when it went back to the queue. `null` = none, the default branch.
 */
export function carriedBranch(
  task: { deliveryBranch?: string | null; priorBranch?: string | null },
  // Branches known to exist nowhere (see `BRANCH_NOWHERE_REASON`): skipped, the next candidate carries.
  skip?: ReadonlySet<string>,
): string | null {
  for (const candidate of [task.deliveryBranch, task.priorBranch]) {
    const name = candidate?.trim();
    if (name && !skip?.has(name)) return name;
  }
  return null;
}

/** `ensureBranchOnOrigin`'s answer for a branch that is neither in the checkout nor on origin. */
export const BRANCH_NOWHERE_REASON = "il ramo non c'è né qui né su origin";

/**
 * The delivery commit of a node round that came back with nothing planted and
 * no commit of its own: there is a delivery, and it is not in this checkout.
 * No real commit has this id, so the land's `delivery-absent` check refuses it
 * (otherwise `no-branch` or `priorBranch` would close the card over code that
 * never arrived).
 */
export const UNPLANTED_DELIVERY_COMMIT = "0".repeat(40);

/** `guard` is set when the push-guard (not git itself) refused: its own list of what it found. */
export type BranchOnOrigin = { ok: true } | { ok: false; reason: string; guard?: string };
export type BundleReach = number | "whole";

/** The real git: bounded, no prompt for credentials (a prompt nobody answers is a hang). */
export const branchGit: GitRunner = (cwd, args) =>
  runGit(cwd, args, { timeoutMs: SPAWN_TIMEOUT.commit, env: { GIT_TERMINAL_PROMPT: "0" } });

/** A plain branch name: it becomes a git argument, so a dash or `..` is refused. */
export function isPlainBranchName(name: string): boolean {
  return /^[A-Za-z0-9._][A-Za-z0-9._/-]{0,199}$/.test(name) && !name.includes("..") && !name.endsWith("/") && !name.endsWith(".lock");
}

export async function ensureBranchOnOrigin(
  repoPath: string | null | undefined,
  branch: string,
  run: GitRunner = branchGit,
): Promise<BranchOnOrigin> {
  if (!repoPath) return { ok: false, reason: "il progetto non ha un checkout su questa macchina" };
  if (!isPlainBranchName(branch)) return { ok: false, reason: `«${branch}» non è un nome di ramo valido` };
  const local = await run(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  if (local.code !== 0) {
    // Not in this checkout (pruned after a land, or born elsewhere): only origin can have it.
    const remote = await run(repoPath, ["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`]);
    return remote.code === 0 ? { ok: true } : { ok: false, reason: BRANCH_NOWHERE_REASON };
  }
  // Already there at this exact tip: no push, so no pre-push hook. A retry after a
  // publish that ran past its deadline (409) then answers at once instead of
  // paying the hook again and sending the agent back to the start.
  const sha = local.stdout.trim();
  if (sha) {
    const remote = await run(repoPath, ["ls-remote", "--heads", "origin", `refs/heads/${branch}`]);
    if (remote.code === 0 && remote.stdout.split("\n").some((l) => l.split(/\s+/)[0] === sha)) return { ok: true };
  }
  const push = await run(repoPath, ["push", "origin", `refs/heads/${branch}:refs/heads/${branch}`]);
  if (push.code === 0) return { ok: true };
  if (await originContains(repoPath, branch, run)) return { ok: true };
  if (await publishRedoneBranch(repoPath, branch, run)) return { ok: true };
  const output = push.stderr || push.stdout;
  const guard = pushGuardFindings(output);
  return { ok: false, reason: `push rifiutato: ${pushRefusalReason(output, push.code)}`, ...(guard ? { guard } : {}) };
}

/**
 * A card's branch that the land redid on top of main (rebase, no merge of main
 * into it) no longer descends from what origin has: the plain push is refused
 * as non-fast-forward and the delivery stays unpublished (card 37b02528).
 * Only the card's own branch (`topics/*`) is ever replaced, and only when every
 * commit origin holds beyond what this checkout has has its patch-id here
 * (`git cherry`: same change, other base). The push carries
 * `--force-with-lease` on the sha read just before, so a third party that moved
 * the branch in the meantime is never overwritten.
 */
async function publishRedoneBranch(repoPath: string, branch: string, run: GitRunner): Promise<boolean> {
  if (!branch.startsWith("topics/")) return false;
  const listed = await run(repoPath, ["ls-remote", "--heads", "origin", `refs/heads/${branch}`]);
  const leased = listed.code === 0 ? (listed.stdout.trim().split(/\s+/)[0] ?? "") : "";
  if (!/^[0-9a-f]{40,64}$/.test(leased)) return false;
  const fetched = await run(repoPath, ["fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
  if (fetched.code !== 0) return false;
  const cherry = await run(repoPath, ["cherry", `refs/heads/${branch}`, leased]);
  if (cherry.code !== 0) return false;
  // "+" = a commit of origin's branch whose change this checkout does not have: not ours to drop.
  if (cherry.stdout.split("\n").some((l) => l.startsWith("+"))) return false;
  const forced = await run(repoPath, ["push", `--force-with-lease=refs/heads/${branch}:${leased}`, "origin", `refs/heads/${branch}:refs/heads/${branch}`]);
  return forced.code === 0;
}

/**
 * What the push-guard said, when it is the one that refused. Two shapes:
 * the real one (a `[push-guard] <remote> ... push fermato, N dati` header, then // allow-italian: quotes the guard wording
 * one `<sha>  <file>:<line>  <kind>` row per finding, then a how-to-fix tail)
 * and the older `✗ ... pubblicherebbe` one. The header and the rows are kept,
 * the tail (rewrite hint, bypass switch) is dropped. `null` = the refusal came
 * from somewhere else.
 */
export function pushGuardFindings(output: string): string | null {
  const lines = output.split("\n").map((l) => l.trimEnd());
  const start = lines.findIndex((l) => /^\s*(?:\[push-guard\].*push fermato|✗.*pubblicherebbe|✗.*non ha potuto misurare)/i.test(l));
  if (start < 0) return null;
  const kept: string[] = [lines[start]!.trim()];
  for (const l of lines.slice(start + 1)) {
    if (!l.trim()) continue;
    // Findings are indented rows; the first flush-left line after the header is the how-to-fix tail.
    if (!/^\s/.test(l)) break;
    if (/^\s*(?:Il push e' fermo|Se il nome|Se il ramo|\d\. )/.test(l)) break;
    kept.push(l.trim());
  }
  return kept.join("\n").slice(0, 1500);
}

/**
 * A refused push whose branch origin is only AHEAD on: every commit here is
 * already there, and the other machine starts from origin's tip. On 27/11/2026
 * nine cards were held for hours as "non-fast-forward": the land's merge of main
 * had reached origin, then this checkout's copy went back to the commit before
 * it (so a node without origin gets a bundle it can apply). The local branch is
 * left where it is, for that bundle.
 */
async function originContains(repoPath: string, branch: string, run: GitRunner): Promise<boolean> {
  const tracking = `refs/remotes/origin/${branch}`;
  const fetched = await run(repoPath, ["fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${branch}:${tracking}`]);
  if (fetched.code !== 0) return false;
  return (await run(repoPath, ["merge-base", "--is-ancestor", `refs/heads/${branch}`, tracking])).code === 0;
}

/**
 * The line of a refused push that says WHY. git closes every refusal with the
 * same "error: failed to push some refs to <remote>" and then its hints, so
 * the last line named nothing: the PC cards of 2026-11-03 were parked with that
 * sentence and no way to tell a non-fast-forward from a hook from a lock. The
 * reason is the last line that is neither that closing line, a hint, nor the
 * "To <remote>" header.
 */
export function pushRefusalReason(output: string, code: number): string {
  const lines = output.split("\n").map((l) => l.trim()).filter(Boolean);
  const telling = lines.filter((l) => !/^error: failed to push some refs/.test(l) && !/^hint:/.test(l) && !/^To /.test(l));
  return (telling.at(-1) ?? lines.at(-1) ?? `exit ${code}`).slice(0, 160);
}

/**
 * Where a branch that came as a bundle lives on the node. Not `origin/<name>`:
 * that ref belongs to fetch, and a bundle must never pass for what origin said.
 */
export function carriedRef(branch: string): string {
  return `refs/topics/carried/${branch}`;
}

/**
 * The branch as a git bundle. `null` = no such local branch.
 *
 * Thin when it can be: everything already on the origin default branch is
 * left out (`--not origin/HEAD`), because the node's checkout is a clone of
 * that origin. The whole history of topics-app is 135 MB, and the PC's run
 * route answered 413 to it: on 10/11 six cards waited as «node not answering»
 * for an hour. Whole history only when the thin one cannot be made (no
 * `origin/HEAD`, or the branch has nothing of its own beyond it).
 */
export async function bundleBranch(
  repoPath: string | null | undefined,
  branch: string,
  run: GitRunner = branchGit,
  // How far behind the sender's origin/HEAD the receiver's checkout may be: 0 = the receiver
  // has fetched at least as recently as the sender (the card lane's assumption).
  marginCommits: BundleReach = 0,
): Promise<Uint8Array | null> {
  if (!repoPath || !isPlainBranchName(branch)) return null;
  const dir = await mkdtemp(join(tmpdir(), "topics-carry-"));
  try {
    const file = join(dir, "branch.bundle");
    const ref = `refs/heads/${branch}`;
    // In order: without what origin's default holds; for a branch with nothing
    // of its own (git refuses an empty bundle) just its tip, whose parent the
    // node's clone has; the whole history last.
    // The tip-only bundle is safe only when origin/HEAD exists and already holds
    // the parent: without it the node may lack the branch's history entirely.
    const hasOriginHead = (await run(repoPath, ["rev-parse", "--verify", "-q", "refs/remotes/origin/HEAD"])).code === 0;
    // A margin leaves out only what origin's default held `marginCommits` back, so a node that
    // has not fetched the newest commits still has every prerequisite.
    const marginBase = typeof marginCommits === "number" && marginCommits > 0 ? await originHeadAncestor(repoPath, marginCommits, run) : null;
    const thin = [["--not", "refs/remotes/origin/HEAD"], ["--not", `${ref}~1`], []];
    const attempts = marginCommits === "whole" ? [[]] : !hasOriginHead
      ? [[]]
      : marginCommits === 0
        ? thin
        // With a margin the cut-at-origin/HEAD tries are what the node refuses: never them.
        : marginBase ? [["--not", marginBase], []] : [[]];
    for (const not of attempts) {
      const made = await run(repoPath, ["bundle", "create", file, ref, ...not]);
      if (made.code === 0) return new Uint8Array(await readFile(file));
    }
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * The card's branch as a bundle for a node, even when only origin has it.
 *
 * `ensureBranchOnOrigin` accepts a branch that is no longer in this checkout
 * (pruned after a land, or born on another machine) because origin has it. A
 * node without GitHub access then answers `branch_unreachable`, and
 * `bundleBranch` had no local ref to pack: on 25/11 ed621d32 was retried every
 * 5 minutes for hours as "node not answering". The branch is borrowed from
 * origin for the bundle and the borrowed ref is removed afterwards, only if it
 * still points where the fetch put it.
 */
export async function bundleBranchForNode(
  repoPath: string | null | undefined,
  branch: string,
  run: GitRunner = branchGit,
  reach: BundleReach = 0,
): Promise<Uint8Array | null> {
  if (!repoPath || !isPlainBranchName(branch)) return null;
  const ref = `refs/heads/${branch}`;
  if ((await run(repoPath, ["rev-parse", "--verify", "-q", ref])).code === 0) return bundleBranch(repoPath, branch, run, reach);
  const fetched = await run(repoPath, ["fetch", "--no-tags", "-q", "origin", `${ref}:${ref}`]);
  if (fetched.code !== 0) return null;
  const borrowed = (await run(repoPath, ["rev-parse", "--verify", "-q", ref])).stdout.trim();
  try {
    return await bundleBranch(repoPath, branch, run, reach);
  } finally {
    if (borrowed) await run(repoPath, ["update-ref", "-d", ref, borrowed]);
  }
}

/**
 * The first-parent ancestor `n` commits behind origin/HEAD. On a shorter history, null:
 * the caller's next try (the whole history) then carries everything, which is small anyway.
 */
async function originHeadAncestor(repoPath: string, n: number, run: GitRunner): Promise<string | null> {
  const r = await run(repoPath, ["rev-parse", "--verify", "-q", `refs/remotes/origin/HEAD~${n}`]);
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/**
 * Plants a carried bundle as `carriedRef(branch)` in the node's checkout. `sourceBranch` is
 * the bundle's own head when it differs: a node's run delivers under its worktree branch
 * (`topics/<name>`), not under the `topics-child-<id>` the parent adopts (16/11: every child
 * that came back was lost on "couldn't find remote ref").
 */
export async function plantCarriedBranch(
  repoPath: string,
  branch: string,
  bytes: Uint8Array,
  run: GitRunner = branchGit,
  sourceBranch: string = branch,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!isPlainBranchName(branch) || !isPlainBranchName(sourceBranch)) return { ok: false, reason: "not a valid branch name" };
  const dir = await mkdtemp(join(tmpdir(), "topics-carry-"));
  try {
    const file = join(dir, "branch.bundle");
    await writeFile(file, bytes);
    let verified = await run(repoPath, ["bundle", "verify", file]);
    // The bundle leaves out what the sender's origin/HEAD holds. A node whose checkout has not
    // fetched since then lacks those commits: one fetch of origin brings them (16/11, the PC
    // refused every child with "lacks these prerequisite commits").
    if (verified.code !== 0 && /prerequisite/i.test(verified.stderr ?? "")) {
      await run(repoPath, ["fetch", "--no-tags", "-q", "origin"]);
      verified = await run(repoPath, ["bundle", "verify", file]);
    }
    if (verified.code !== 0) return { ok: false, reason: `invalid bundle: ${(verified.stderr ?? "").trim().slice(-120)}` };
    const fetched = await run(repoPath, ["fetch", "--no-tags", file, `+refs/heads/${sourceBranch}:${carriedRef(branch)}`]);
    return fetched.code === 0 ? { ok: true } : { ok: false, reason: `fetch from bundle failed: ${(fetched.stderr ?? "").trim().slice(-120)}` };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
