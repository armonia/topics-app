/**
 * A new attempt on the same card starts from the previous attempt's work.
 *
 * Measured over 7 days (late 2026-11): 56 cards with several attempts burned
 * 11.3M of the 19.4M card tokens. The usual loop: the agent commits, declares
 * a wait (pre-review red under load, quota), the card goes back to `todo`, and
 * the next launch opened a FRESH worktree from main with a fresh chat: the new
 * agent redid the same commit from scratch, up to nine times in a row.
 *
 * Where the new attempt's worktree comes from:
 * 1. the previous attempt's worktree, when it still exists (same branch);
 * 2. the previous attempt's BRANCH in a new folder, when the folder (and its
 *    `worktrees` row) is gone but the branch is alive and not landed. Measured
 *    on 2026-12-13: 63 of 111 worktree changes in 48 h had the old branch
 *    alive, 46 with commits outside origin/main, and every one restarted from
 *    main. A missing row is not an unknown base: the base is read from git;
 * 3. else from scratch, as before.
 * Fail-closed: when in doubt, from scratch with the reason in the kickoff. An
 * interrupted rebase/merge/cherry-pick, a branch already in the base (checked
 * after a fetch), a different or unknown base, any git error.
 */
import { githubGate, isGithubCall } from "../../scripts/lib/git/github-gate";
import { existsSync } from "fs";
import { join } from "path";
import type { TaskAttempt, TaskAttemptStore } from "./task-attempts";
import { runBounded, SPAWN_TIMEOUT } from "../../scripts/lib/git/bounded-spawn";

export interface CarriedWorktree {
  worktreeId: string;
  /** The branch the work resumes from; null = fresh worktree. */
  carriedBranch: string | null;
  /** true = the previous attempt's directory, false = a new one. */
  reused: boolean;
  /** A new directory on the previous attempt's branch (its folder was gone). */
  revived?: boolean;
  /** Revived, but origin/<base> did not merge in by itself: the conflicting files, for the agent to merge. */
  mergeConflict?: string[];
  /** Why a previous attempt was NOT resumed (said in the kickoff); null = nothing to resume or resumed. */
  freshReason?: string | null;
  /** The previous branch is alive and could not be reopened: said on the card, a restart from the base is never silent. */
  cardNote?: string;
  /** `git status --short` of a reused worktree: uncommitted work the agent must see. */
  uncommitted?: string[];
}

/** What git says about the previous branch before resuming it. */
export interface ResumeFacts {
  /** An interrupted operation in the worktree's gitdir (rebase-merge, rebase-apply, MERGE_HEAD, CHERRY_PICK_HEAD). */
  pendingOp: string | null;
  /** The branch is already in the base (ancestor of origin/<base>, or merging it into the base changes nothing). */
  landed: boolean;
  /** The base the branch was born from, normalized (e.g. `main`); null = unknown, which blocks. */
  base: string | null;
  /** The base was not recorded (row gone) and was read from git: the branch shares history with origin/<base>. */
  baseDerived?: boolean;
  /** `git status --short` lines of the live worktree, when there is one. */
  uncommitted?: string[];
  /** The previous worktree's directory, as registered. */
  worktreePath?: string | null;
  /** The registered directory no longer exists: nothing is resumed, the kickoff names the branch. */
  worktreeGone?: boolean;
  /** A git check failed or could not run: fail-closed, nothing is resumed. */
  error?: string | null;
}

export interface RevivedWorktree {
  worktreeId: string;
  /** origin/<base> merged with conflicts and the merge was aborted: these files. Empty = merged or nothing to merge. */
  mergeConflict: string[];
}

export type ResumeProbe = (ref: {
  projectStoreId: string;
  worktreeId: string | null;
  branch: string;
  baseBranch: string;
}) => Promise<ResumeFacts | null> | ResumeFacts | null;

/** Null = the branch can be resumed; else the reason to start from scratch. Fail-closed: when in doubt, block. */
export function resumeBlockReason(facts: ResumeFacts, baseBranch: string): string | null {
  if (facts.error) return `the checks on the previous branch failed (${facts.error})`;
  if (facts.pendingOp) return `an interrupted ${facts.pendingOp} was left in the previous worktree`;
  if (facts.landed && facts.uncommitted?.length) {
    return `the previous branch is already in ${baseBranch}, but its worktree \`${facts.worktreePath ?? "?"}\` still has uncommitted changes. ` +
      "That worktree was left untouched: copy from it whatever is still needed. Its `git status --short`:\n" +
      facts.uncommitted.slice(0, 30).map((l) => "    " + l).join("\n");
  }
  if (facts.landed) return `the previous branch is already in ${baseBranch}`;
  if (!facts.base) return "the previous branch's base is not a known branch";
  if (facts.base !== baseBranch) return `the previous branch was based on ${facts.base}, the card asks for ${baseBranch}`;
  return null;
}

/** Normalizes a stored baseRef: `origin/main` → `main`; a sha or an attempt branch → unknown. */
export function normalizeBaseRef(ref: string | null | undefined): string | null {
  if (!ref) return null;
  if (ref.startsWith("refs/topics/")) return null; // a carried-work ref (archive of a moved branch), not a base branch
  const name = ref.replace(/^refs\/remotes\//, "").replace(/^refs\/heads\//, "").replace(/^origin\//, "");
  if (/^[0-9a-f]{7,40}$/.test(name) || name.startsWith("topics/")) return null;
  return name;
}

/** Short on purpose: a slow remote must not hold a launch, and a failed fetch only means «start from scratch». */
export const RESUME_FETCH_TIMEOUT_MS = 10_000;

/** The questions to git, on the real repo. Any failure is reported in `error` and blocks the resume. */
export async function probeResumeGit(input: {
  repoPath: string;
  worktreePath: string | null;
  branch: string;
  baseBranch: string;
  recordedBase: string | null;
  fetchTimeoutMs?: number;
}): Promise<ResumeFacts> {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  const git = async (cwd: string, args: string[], timeoutMs: number = SPAWN_TIMEOUT.query) => {
    if (isGithubCall(["git", ...args])) {
      try { await githubGate().acquire(); }
      catch (e) { return { code: -1, out: e instanceof Error ? e.message : String(e) }; }
    }
    const r = await runBounded(["git", ...args], { cwd, env, timeoutMs });
    if (r.spawnFailed || r.timedOut || r.exitCode === null) return { code: -1, out: r.spawnError ?? r.stderr };
    return { code: r.exitCode, out: r.stdout };
  };
  const base = normalizeBaseRef(input.recordedBase);
  const worktreeGone = !input.worktreePath || !existsSync(input.worktreePath);
  const facts: ResumeFacts = { pendingOp: null, landed: false, base, worktreePath: input.worktreePath, worktreeGone };
  const fail = (error: string): ResumeFacts => ({ ...facts, error });
  // No usable recorded base = the `worktrees` row is gone, or it holds a sha / an attempt branch (a node's
  // checkout records what it was born from, not a branch name): the base is read from git below, which
  // still refuses a branch born from ANOTHER branch. Before, a node's card lost its turn at every restart.
  const deriveBase = base == null;
  // A recorded base that is unknown or different: blocked already, no need to ask git anything else.
  if (!deriveBase && (!base || base !== input.baseBranch)) return facts;
  if (!worktreeGone) {
    const gd = (await git(input.worktreePath!, ["rev-parse", "--absolute-git-dir"]));
    if (gd.code !== 0) return fail("cannot read the previous worktree's git dir");
    const dir = gd.out.trim();
    const ops: Array<[string, string]> = [["rebase-merge", "rebase"], ["rebase-apply", "rebase"], ["MERGE_HEAD", "merge"], ["CHERRY_PICK_HEAD", "cherry-pick"]];
    for (const [file, op] of ops) if (existsSync(join(dir, file))) { facts.pendingOp = op; break; }
    const st = (await git(input.worktreePath!, ["status", "--short"]));
    if (st.code !== 0) return fail("git status failed in the previous worktree");
    facts.uncommitted = st.out.split("\n").filter((l) => l.trim());
  }
  if ((await git(input.repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${input.branch}`])).code !== 0) {
    return fail(`branch ${input.branch} not found`);
  }
  // «Already in main» is only true against a fresh main: a stale origin/<base> would resume landed work.
  const fetched = await git(input.repoPath, ["fetch", "--quiet", "origin", input.baseBranch], input.fetchTimeoutMs ?? RESUME_FETCH_TIMEOUT_MS);
  if (fetched.code !== 0) return fail(`git fetch origin ${input.baseBranch} failed`);
  const upstream = `origin/${input.baseBranch}`;
  if ((await git(input.repoPath, ["rev-parse", "--verify", "--quiet", upstream])).code !== 0) return fail(`${upstream} not found`);
  if (deriveBase) {
    // No recorded base: the card's base (its base_branch, else the project's), unless git shows the branch
    // was born from ANOTHER branch: a branch tip in its history that the base does not have. Fail-closed.
    // A recorded sha is a claim, not noise: it must be a commit of the branch's history that the base has too.
    const recordedRef = input.recordedBase?.replace(/^refs\/remotes\//, "").replace(/^origin\//, "") ?? null;
    if (recordedRef && (/^[0-9a-f]{7,40}$/.test(recordedRef) || recordedRef.startsWith("refs/topics/"))) {
      for (const [a, b] of [[recordedRef, input.branch], [recordedRef, upstream]]) {
        if ((await git(input.repoPath, ["merge-base", "--is-ancestor", a, b])).code !== 0) return facts;
      }
    }
    const mb = await git(input.repoPath, ["merge-base", input.branch, upstream]);
    if (mb.code !== 0 || !mb.out.trim()) return facts;
    const tips = async (ref: string) => {
      const r = await git(input.repoPath, ["for-each-ref", "--merged", ref, "--format=%(refname)", "refs/heads", "refs/remotes"]);
      return r.code === 0 ? new Set(r.out.split("\n").filter((l) => l.trim())) : null;
    };
    const inBranch = await tips(input.branch);
    const inBase = await tips(upstream);
    if (!inBranch || !inBase) return fail("git for-each-ref failed");
    const own = (ref: string) => ref === `refs/heads/${input.branch}` || ref.endsWith(`/${input.branch}`) && ref.startsWith("refs/remotes/");
    const foreign = [...inBranch].filter((ref) => !inBase.has(ref) && !own(ref));
    if (foreign.length) return facts;
    facts.base = input.baseBranch;
    facts.baseDerived = true;
  }
  const ancestor = (await git(input.repoPath, ["merge-base", "--is-ancestor", input.branch, upstream])).code;
  if (ancestor === 0) facts.landed = true;
  else if (ancestor !== 1) return fail("git merge-base failed");
  else {
    // Squash-landed = merging the branch into the base changes nothing. `git cherry` judged commit by
    // commit and missed a 3-commit branch landed as one squash. A conflict (exit 1) = not landed.
    const merged = await git(input.repoPath, ["merge-tree", "--write-tree", upstream, input.branch]);
    if (merged.code !== 0 && merged.code !== 1) return fail("git merge-tree failed");
    const baseTree = await git(input.repoPath, ["rev-parse", `${upstream}^{tree}`]);
    if (baseTree.code !== 0) return fail("git rev-parse of the base tree failed");
    facts.landed = merged.code === 0 && merged.out.split("\n")[0].trim() === baseTree.out.trim();
  }
  return facts;
}

/** The latest attempt with a worktree whose work still belongs to the card. */
export function previousAttemptWithWorktree(attempts: TaskAttempt[]): TaskAttempt | null {
  const usable = attempts
    // discarded = a person picked another attempt: that work is not resumed.
    .filter((a) => a.worktreeId && a.state !== "discarded")
    .sort((a, b) => b.idx - a.idx);
  return usable[0] ?? null;
}

export async function resolveCarriedWorktree(input: {
  taskId: string;
  projectStoreId: string;
  baseBranch?: string | null;
  /** A node's mirror card: its branch is born from what origin published. */
  publishedOnly?: boolean;
  attempts?: TaskAttemptStore;
  createWorktree: (projectStoreId: string, opts?: { baseBranch?: string; publishedOnly?: boolean }) => Promise<string>;
  worktreeBranch?: (worktreeId: string) => string | null;
  /** Absent = nothing is resumed (fail-closed). */
  resumeProbe?: ResumeProbe;
  /** A new folder on the EXISTING branch (folder gone, branch alive). Absent or failing = from scratch. */
  reviveWorktree?: (projectStoreId: string, branch: string, opts: { baseBranch: string }) => Promise<RevivedWorktree>;
  /** The card's land state: a land queued or done deletes the branch, so it is never resumed. */
  landing?: { landingState?: string | null; landIntent?: string | null };
  log?: (msg: string, err?: unknown) => void;
}): Promise<CarriedWorktree> {
  const { taskId, projectStoreId, attempts, createWorktree, worktreeBranch, resumeProbe, log } = input;
  const baseBranch = input.baseBranch || "main";
  const fresh = async (freshReason: string | null): Promise<CarriedWorktree> => {
    if (freshReason) log?.(`not resuming previous attempt for ${taskId}: ${freshReason}`);
    const born = {
      ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
      ...(input.publishedOnly ? { publishedOnly: true } : {}),
    };
    const worktreeId = await createWorktree(projectStoreId, Object.keys(born).length > 0 ? born : undefined);
    return { worktreeId, carriedBranch: null, reused: false, freshReason };
  };
  let prev: TaskAttempt | null = null;
  try { prev = attempts ? previousAttemptWithWorktree(attempts.list(taskId)) : null; } catch { prev = null; }
  if (!prev?.worktreeId) return fresh(null);
  if (!resumeProbe) return fresh("the resume checks are not available");
  // The land squashes the branch into the base and deletes it: resuming it would race the land.
  if (input.landing?.landingState === "landed") return fresh(`the card's work is already landed in ${baseBranch}`);
  if (input.landing?.landIntent) return fresh("a land of this card is queued: its branch belongs to the land now");
  let registeredBranch: string | null = null;
  try { registeredBranch = worktreeBranch?.(prev.worktreeId) ?? null; } catch { registeredBranch = null; }
  const branch = registeredBranch ?? prev.branch;
  if (!branch) return fresh("the previous branch is not known");
  let facts: ResumeFacts | null = null;
  try {
    facts = await resumeProbe({ projectStoreId, worktreeId: prev.worktreeId, branch, baseBranch });
  } catch (err) {
    log?.(`resume probe failed for ${taskId}`, err);
  }
  if (!facts) return fresh("the checks on the previous branch could not run");
  const reason = resumeBlockReason(facts, baseBranch);
  if (reason) return fresh(reason);
  if (facts.worktreeGone || !registeredBranch) {
    // The branch is alive and not landed: a new folder on IT, never a restart from main.
    let cardNote: string | undefined;
    if (input.reviveWorktree) {
      try {
        const rv = await input.reviveWorktree(projectStoreId, branch, { baseBranch });
        return { worktreeId: rv.worktreeId, carriedBranch: branch, reused: false, revived: true, freshReason: null, uncommitted: [], mergeConflict: rv.mergeConflict };
      } catch (err) {
        log?.(`reviving branch ${branch} failed for ${taskId}`, err);
        cardNote = branchNotReopenedNote(branch, baseBranch);
      }
    }
    const restarted = await fresh(`the previous worktree folder is gone; its branch \`${branch}\` is still in the repo: ` +
      `inspect it with \`git log ${baseBranch}..${branch}\` and cherry-pick what is still needed`);
    return cardNote ? { ...restarted, cardNote } : restarted;
  }
  return { worktreeId: prev.worktreeId, carriedBranch: branch, reused: true, freshReason: null, uncommitted: facts.uncommitted ?? [] };
}

/** A launch deferred after the worktree was resolved: only a worktree born for THIS launch is cleaned. */
export async function releaseDeferredWorktree(
  carried: CarriedWorktree,
  cleanup: (worktreeId: string) => Promise<unknown>,
): Promise<void> {
  // A reused worktree is the previous attempt's work: a deferral never touches it.
  if (carried.reused || carried.revived) return;
  await cleanup(carried.worktreeId);
}

/** The first line the new agent reads: work exists, do not redo it. */
export function carryOverKickoffNote(branch: string, uncommitted: string[] = []): string {
  const dirty = uncommitted.length
    ? `It also left uncommitted changes (\`git status --short\`):\n${uncommitted.slice(0, 30).map((l) => "    " + l).join("\n")}\n`
    : "";
  return `A previous attempt on this card already worked on branch \`${branch}\` and its commits are in your working tree. ` +
    "Read `git log main..HEAD`, `git status --short` (uncommitted changes count as work too) and the card's comments first, " +
    "then continue from there: do not redo work that is already committed or already in the tree.\n" + dirty + "\n";
}

/** A revived branch whose merge of the base stopped on a conflict: said to the agent, never silent. */
export function mergeConflictNote(branch: string, baseBranch: string, files: string[]): string {
  return `Ripreso il tuo ramo \`${branch}\`; ${baseBranch} non si fonde da solo: conflitto in ${files.map((f) => `\`${f}\``).join(", ")}, fondi tu ` +
    `(\`git merge origin/${baseBranch}\`).`;
}

/** On the card, for the person: its work is on a branch this attempt does not start from. */
export function branchNotReopenedNote(branch: string, baseBranch: string): string {
  return `Il ramo \`${branch}\` di questa card esiste ancora, ma non si è potuto riaprire: questo tentativo riparte da ${baseBranch}.`; // allow-italian: card thread text
}

/** Why this attempt starts from scratch although a previous one exists. */
export function freshStartKickoffNote(reason: string): string {
  return `A previous attempt on this card exists but was NOT resumed: ${reason}. This attempt starts from scratch on the card's base branch.\n\n`;
}

/**
 * Does the previous attempt still have a live turn? Then a second launch on
 * the same card is a duplicate: two agents paid for the same work (and, with
 * the worktree carried over, in the same directory).
 */
export function liveAttemptSession(
  attempts: TaskAttempt[],
  isSessionBusy?: (sessionKey: string) => boolean,
): string | null {
  if (!isSessionBusy) return null;
  for (const a of attempts) {
    if (a.state !== "running" || !a.topicId) continue;
    const key = "topic:" + a.topicId.slice(0, 8);
    try { if (isSessionBusy(key)) return key; } catch { /* when unsure, do not block */ }
  }
  return null;
}
