/**
 * D20 visual proof for a card a NODE delivered.
 *
 * A node's branch is only planted in this machine's checkout: no worktree, no
 * topic. The review preview and `writeVisualProof` both work from a card's
 * worktree, so those cards never got a `visual-proof.json`, and the PR check
 * that wants one per touched `.tsx` had to be loosened for everybody.
 *
 * Route chosen: THIS machine lends the card a throwaway worktree of the planted
 * branch, runs the very same review preparation a local card goes through
 * (preview server, screenshots, proof written and committed on the branch), and
 * removes the worktree. Writing it on the node instead would need a browser
 * there, and a node is any machine a person pairs: this one already has the
 * screenshot stack, the memory floor and the proof writer in one place.
 */
import { SPAWN_TIMEOUT } from "../lib/bounded-spawn";
import type { RunGitResult } from "../lib/run-git";
import type { PreviewWorktree } from "./preview-manager";

export interface NodeProofDeps {
  /** The checkout the branch was planted in, `null` when this machine has none for the card. */
  repoPathOf(taskId: string): string | null;
  runGit(cwd: string, args: string[], opts: { timeoutMs: number }): Promise<RunGitResult>;
  /** A fresh, not yet existing path for the throwaway worktree. */
  scratchPath(taskId: string): string;
  /** The memory floor: a sentence when one more server must not start, else `null`. */
  floorBlock(): string | null;
  /** Makes the card's worktree lookup answer with `wt` until the returned function runs. */
  lend(taskId: string, wt: PreviewWorktree): () => void;
  needsProof(taskId: string, wt: PreviewWorktree): boolean;
  /** The preview manager's own review preparation: boots, photographs, writes and commits the proof. */
  prepare(taskId: string): Promise<void>;
  /** Stops the preview server the preparation started. */
  stopPreview(taskId: string): Promise<void>;
  removeDir(path: string): void;
  note(taskId: string, content: string): void;
  log(msg: string, err?: unknown): void;
}

/** What a person reads when the proof could not be written for a node card: the note, never a silent red. */
export const NODE_PROOF_NOTE_PREFIX = "Prova visiva D20: non scritta (consegna dal nodo).";

/**
 * Returns the branch tip after the proof commit, or `null` when nothing was
 * written (no `.tsx` touched, nothing to do, or the reason went to a note).
 * The throwaway worktree is removed on every path.
 */
export async function proveNodeDelivery(
  deps: NodeProofDeps,
  args: { taskId: string; projectId: string; branch: string },
): Promise<string | null> {
  const { taskId, projectId, branch } = args;
  const repo = deps.repoPathOf(taskId);
  if (!repo) return null;

  const path = deps.scratchPath(taskId);
  let added = false;
  let release: (() => void) | null = null;
  try {
    const before = await deps.runGit(repo, ["rev-parse", "--verify", `refs/heads/${branch}`], { timeoutMs: SPAWN_TIMEOUT.query });
    if (before.code !== 0) return null;
    const tipBefore = before.stdout.trim();

    const add = await deps.runGit(repo, ["worktree", "add", path, branch], { timeoutMs: SPAWN_TIMEOUT.long });
    if (add.code !== 0) {
      deps.note(taskId, `${NODE_PROOF_NOTE_PREFIX} Non riesco a creare il worktree del ramo \`${branch}\`: ${add.stderr.trim() || "git non risponde"}.`);
      return null;
    }
    added = true;

    const wt: PreviewWorktree = { id: `node-proof-${taskId}`, absPath: path, branchName: branch, projectId, mode: "branch" };
    release = deps.lend(taskId, wt);
    if (!deps.needsProof(taskId, wt)) return null;

    // The preview is one more server: it asks the same floor a chat preview does.
    const blocked = deps.floorBlock();
    if (blocked) {
      deps.note(taskId, `${NODE_PROOF_NOTE_PREFIX} ${blocked}`);
      return null;
    }

    await deps.prepare(taskId);

    const after = await deps.runGit(repo, ["rev-parse", "--verify", `refs/heads/${branch}`], { timeoutMs: SPAWN_TIMEOUT.query });
    const tipAfter = after.code === 0 ? after.stdout.trim() : "";
    return tipAfter && tipAfter !== tipBefore ? tipAfter : null;
  } catch (err) {
    deps.log(`[node-proof] ${taskId}`, err);
    deps.note(taskId, `${NODE_PROOF_NOTE_PREFIX} ${err instanceof Error ? err.message : String(err)}.`);
    return null;
  } finally {
    release?.();
    try { await deps.stopPreview(taskId); } catch (err) { deps.log(`[node-proof] stop preview ${taskId}`, err); }
    if (added) {
      const gone = await deps.runGit(repo, ["worktree", "remove", "--force", path], { timeoutMs: SPAWN_TIMEOUT.long }).catch(() => null);
      if (!gone || gone.code !== 0) deps.log(`[node-proof] worktree ${path} not removed by git`, gone?.stderr);
      try { deps.removeDir(path); } catch (err) { deps.log(`[node-proof] rm ${path}`, err); }
      await deps.runGit(repo, ["worktree", "prune"], { timeoutMs: SPAWN_TIMEOUT.query }).catch(() => null);
    }
  }
}
