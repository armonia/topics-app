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
 * 2. else a worktree born from the previous branch, when the branch exists;
 * 3. else from scratch, as before.
 * Never resumed (from scratch, reason in the kickoff): an interrupted
 * rebase/merge/cherry-pick, a branch already in the base, a different base.
 */
import { existsSync } from "fs";
import { join } from "path";
import type { TaskAttempt, TaskAttemptStore } from "./task-attempts";

export interface CarriedWorktree {
  worktreeId: string;
  /** The branch the work resumes from; null = fresh worktree. */
  carriedBranch: string | null;
  /** true = the previous attempt's directory, false = a new one. */
  reused: boolean;
  /** Why a previous attempt was NOT resumed (said in the kickoff); null = nothing to resume or resumed. */
  freshReason?: string | null;
  /** `git status --short` of a reused worktree: uncommitted work the agent must see. */
  uncommitted?: string[];
}

/** What git says about the previous branch before resuming it. */
export interface ResumeFacts {
  /** An interrupted operation in the worktree's gitdir (rebase-merge, rebase-apply, MERGE_HEAD, CHERRY_PICK_HEAD). */
  pendingOp: string | null;
  /** The branch is already in the base (ancestor of origin/<base>, or `git cherry` with no «+»). */
  landed: boolean;
  /** The base the branch was born from, normalized (e.g. `main`); null = unknown. */
  base: string | null;
  /** `git status --short` lines of the live worktree, when there is one. */
  uncommitted?: string[];
}

export type ResumeProbe = (ref: {
  projectStoreId: string;
  worktreeId: string | null;
  branch: string;
  baseBranch: string;
}) => Promise<ResumeFacts | null> | ResumeFacts | null;

/** Null = the branch can be resumed; else the reason to start from scratch. */
export function resumeBlockReason(facts: ResumeFacts, baseBranch: string): string | null {
  if (facts.pendingOp) return `an interrupted ${facts.pendingOp} was left in the previous worktree`;
  if (facts.landed) return `the previous branch is already in ${baseBranch}`;
  // Base sconosciuta (sha, ramo ereditato da un tentativo precedente): non blocca.
  if (facts.base && facts.base !== baseBranch) return `the previous branch was based on ${facts.base}, the card asks for ${baseBranch}`;
  return null;
}

/** Normalizza un baseRef salvato: `origin/main` → `main`; sha o rami di tentativi → sconosciuta. */
export function normalizeBaseRef(ref: string | null | undefined): string | null {
  if (!ref) return null;
  const name = ref.replace(/^refs\/remotes\//, "").replace(/^refs\/heads\//, "").replace(/^origin\//, "");
  if (/^[0-9a-f]{7,40}$/.test(name) || name.startsWith("topics/")) return null;
  return name;
}

/** Le tre domande a git, sul repo vero. Ogni errore di lettura = «non so», che non blocca. */
export function probeResumeGit(input: {
  repoPath: string;
  worktreePath: string | null;
  branch: string;
  baseBranch: string;
  recordedBase: string | null;
}): ResumeFacts {
  const git = (cwd: string, args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    return { ok: r.exitCode === 0, out: r.stdout.toString() };
  };
  let pendingOp: string | null = null;
  let uncommitted: string[] | undefined;
  if (input.worktreePath && existsSync(input.worktreePath)) {
    const gd = git(input.worktreePath, ["rev-parse", "--absolute-git-dir"]);
    if (gd.ok) {
      const dir = gd.out.trim();
      const ops: Array<[string, string]> = [["rebase-merge", "rebase"], ["rebase-apply", "rebase"], ["MERGE_HEAD", "merge"], ["CHERRY_PICK_HEAD", "cherry-pick"]];
      for (const [file, op] of ops) if (existsSync(join(dir, file))) { pendingOp = op; break; }
    }
    const st = git(input.worktreePath, ["status", "--short"]);
    if (st.ok) uncommitted = st.out.split("\n").filter((l) => l.trim());
  }
  let landed = false;
  const upstream = git(input.repoPath, ["rev-parse", "--verify", "--quiet", `origin/${input.baseBranch}`]).ok
    ? `origin/${input.baseBranch}` : input.baseBranch;
  if (git(input.repoPath, ["merge-base", "--is-ancestor", input.branch, upstream]).ok) landed = true;
  else {
    const ch = git(input.repoPath, ["cherry", upstream, input.branch]);
    if (ch.ok) {
      const lines = ch.out.split("\n").filter((l) => l.trim());
      landed = lines.length > 0 && !lines.some((l) => l.startsWith("+"));
    }
  }
  // Un ramo senza commit propri è «antenato» della base, ma le modifiche non committate non sono in main.
  if (uncommitted && uncommitted.length > 0) landed = false;
  return { pendingOp, landed, base: normalizeBaseRef(input.recordedBase), uncommitted };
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
  attempts?: TaskAttemptStore;
  createWorktree: (projectStoreId: string, opts?: { baseBranch?: string }) => Promise<string>;
  worktreeBranch?: (worktreeId: string) => string | null;
  /** Assente = nessun controllo (comportamento dei test storici). */
  resumeProbe?: ResumeProbe;
  log?: (msg: string, err?: unknown) => void;
}): Promise<CarriedWorktree> {
  const { taskId, projectStoreId, attempts, createWorktree, worktreeBranch, resumeProbe, log } = input;
  const baseBranch = input.baseBranch || "main";
  let freshReason: string | null = null;
  let prev: TaskAttempt | null = null;
  try { prev = attempts ? previousAttemptWithWorktree(attempts.list(taskId)) : null; } catch { prev = null; }
  // Le tre condizioni (rebase a metà, ramo già unito, base diversa): una sola basta a ripartire da zero.
  const blocked = async (worktreeId: string | null, branch: string): Promise<{ reason: string | null; facts: ResumeFacts | null }> => {
    if (!resumeProbe) return { reason: null, facts: null };
    let facts: ResumeFacts | null = null;
    try { facts = await resumeProbe({ projectStoreId, worktreeId, branch, baseBranch }); } catch (err) { log?.(`resume probe failed for ${taskId}`, err); }
    return { reason: facts ? resumeBlockReason(facts, baseBranch) : null, facts };
  };
  if (prev?.worktreeId) {
    let liveBranch: string | null = null;
    try { liveBranch = worktreeBranch?.(prev.worktreeId) ?? null; } catch { liveBranch = null; }
    if (liveBranch) {
      const b = await blocked(prev.worktreeId, liveBranch);
      if (!b.reason) return { worktreeId: prev.worktreeId, carriedBranch: liveBranch, reused: true, freshReason: null, uncommitted: b.facts?.uncommitted ?? [] };
      freshReason = b.reason;
    } else if (prev.branch) {
      const b = await blocked(null, prev.branch);
      if (b.reason) freshReason = b.reason;
      else {
        try {
          const worktreeId = await createWorktree(projectStoreId, { baseBranch: prev.branch });
          return { worktreeId, carriedBranch: prev.branch, reused: false, freshReason: null };
        } catch (err) {
          // Branch gone (pruned or landed): start from scratch, as before.
          log?.(`resume from branch ${prev.branch} failed for ${taskId}`, err);
        }
      }
    }
  }
  if (freshReason) log?.(`not resuming previous attempt for ${taskId}: ${freshReason}`);
  const worktreeId = await createWorktree(projectStoreId, input.baseBranch ? { baseBranch: input.baseBranch } : undefined);
  return { worktreeId, carriedBranch: null, reused: false, freshReason };
}

/** A launch deferred after the worktree was resolved: only a worktree born for THIS launch is cleaned. */
export async function releaseDeferredWorktree(
  carried: CarriedWorktree,
  cleanup: (worktreeId: string) => Promise<unknown>,
): Promise<void> {
  // Il worktree ripreso è il lavoro del tentativo precedente: il rinvio non lo tocca.
  if (carried.reused) return;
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
