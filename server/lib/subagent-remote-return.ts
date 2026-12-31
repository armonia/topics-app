/**
 * THE RITORNO LEG of SUBAGENT-26, wired (SUBAGENT-28): once a remote child's
 * run reaches `review` on the node, its branch bundle is fetched and landed
 * in the parent as an ordinary branch — `plantCarriedBranch` (reused as is
 * from the card lane, `branch-on-origin.ts`) then `adoptCarriedBranch`
 * (`subagent-bundle.ts`, SUBAGENT-26). Both already exist; this only
 * sequences them and turns a failed step into a reason, never a throw.
 */
import type { BundleResult } from "../services/node-client";
import { plantCarriedBranch } from "../services/branch-on-origin";
import { adoptCarriedBranch } from "./subagent-bundle";
import type { GitRunner } from "../../scripts/lib/git/own-commits";
import { SPAWN_TIMEOUT } from "../../scripts/lib/git/bounded-spawn";
import { runGit } from "../../scripts/lib/git/run-git";

export interface SettleRemoteChildInput {
  /** The parent's own checkout, where the branch is adopted. */
  repoPath: string;
  branch: string;
  /** The branch the node delivered under (`report.deliveryBranch`): the head its bundle holds. */
  deliveredBranch?: string | null;
  fetchBundle: () => Promise<BundleResult>;
  /** An isolated child (`isolation: "worktree"` on a node): the branch is published on origin once adopted. */
  publish?: boolean;
  run?: GitRunner;
  /**
   * Asked once the bundle is here, right before the first git write: the run may have been
   * replaced while the node was sending, and its branch would sit where the next run's lands.
   */
  stillWanted?: () => boolean;
}

/** `noBranch` = an isolated child that committed nothing: there is no branch to hand over. */
export type SettleRemoteChildResult = { ok: true; noBranch?: true } | { ok: false; reason: string };

const originGit: GitRunner = (cwd, args) => runGit(cwd, args, { timeoutMs: SPAWN_TIMEOUT.commit, env: { GIT_TERMINAL_PROMPT: "0" } });

export async function settleRemoteChildBranch(input: SettleRemoteChildInput): Promise<SettleRemoteChildResult> {
  const { repoPath, branch } = input;
  let bundle: BundleResult;
  try {
    bundle = await input.fetchBundle();
  } catch (err) {
    return { ok: false, reason: `the bundle did not arrive from the node: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (input.stillWanted && !input.stillWanted()) return { ok: false, reason: "the run was replaced while its bundle was coming" };
  if (bundle.empty) {
    // The node knows the base it forked from and counts no commit past it: nothing to bring home.
    if (input.publish && bundle.baseSha) return { ok: true, noBranch: true };
    return { ok: false, reason: "the node answered with no branch bundle" };
  }
  const git = input.run ?? originGit;
  // The node forked from origin as it is now: this checkout may not hold that base yet.
  if (input.publish) await git(repoPath, ["fetch", "--no-tags", "origin"]);
  const planted = await plantCarriedBranch(repoPath, branch, bundle.bytes, input.run, input.deliveredBranch || branch);
  if (!planted.ok) return { ok: false, reason: `branchBundle: ${planted.reason}` };
  const adopted = await adoptCarriedBranch({ repoPath, branch, run: input.run });
  if (!adopted.ok) return adopted;
  if (input.publish) {
    const pushed = await git(repoPath, ["push", "origin", `refs/heads/${branch}:refs/heads/${branch}`]);
    if (pushed.code !== 0) return { ok: false, reason: `branch ${branch} is here but not published on origin: ${(pushed.stderr ?? "").trim()}` };
  }
  return { ok: true };
}
