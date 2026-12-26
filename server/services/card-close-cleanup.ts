/**
 * A CARD CLOSES, ITS FOLDERS GO. No timer: `card-close.ts` says which card closed, and within a minute its
 * checkouts and its evidence folder are in the Trash, or the card says why one stayed.
 *
 * A checkout goes only when the `saved` rule finds nothing to lose (`worktree-gc-saved.ts`), with two facts
 * the timed roads do not have: the card's own chats are over, and a branch already merged needs no remote.
 */
import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { anyInsideDir, isInsideDir } from "../lib/path-containment";
import { createCleanupGate, type CleanupGate, type CleanupGateOptions } from "./cleanup-gate";
import { cardAttachmentsDir, cardEvidenceDir } from "./card-close";
import { removeCardEvidence } from "./card-evidence";
import type { LifecycleHookRunner } from "./lifecycle-hooks";
import type { GitRunner } from "./own-commits";
import type { WorktreeGcDeps as SweepDeps } from "./worktree-gc";
import type { GcRow, GcSettings } from "./worktree-gc-passes";
import type { WorktreeGcDeps } from "./worktree-gc-runner";
import { readOpenPaths, type CleanupFolder } from "./worktree-gc-saved";
import { canonicalPath } from "./worktree-root-gc";

export interface ClosingWorktree { id: string; projectId: string; absPath: string; branchName: string | null; mode: string; archivedCheckoutRef?: string | null }

export interface CardCloserDeps {
  db: Database;
  worktrees: () => ClosingWorktree[];
  repoOf: (w: ClosingWorktree) => string | null;
  /** A checkout under Topics' own roots: one a person made elsewhere is never touched. */
  isOurs: (absPath: string) => boolean;
  gate: CleanupGate;
  branchMerged: (w: ClosingWorktree) => Promise<boolean>;
  /** A terminal, script or session at work in the folder, or null. */
  held: (w: ClosingWorktree) => string | null;
  deleteWorktree: (id: string, opts: { deleteBranch: false; heldNow: () => Promise<string | null>; takeFolder: () => Promise<string | null> }) => Promise<boolean>;
  trash: CleanupGateOptions["trash"];
  readProcessesInside: (absPath: string) => Promise<string | null>;
  isBusy: (taskId: string) => boolean;
  /** A land still queued or running uses the checkout: the closer waits for it. */
  landPending: (taskId: string) => boolean;
  teardownPreview: (taskId: string) => Promise<void>;
  note: (taskId: string, message: string) => void;
  hooks?: LifecycleHookRunner;
  platform?: NodeJS.Platform;
  /** Waits before each attempt. Their sum stays under a minute. */
  delaysMs?: number[];
  landWaitMs?: number;
}

export interface CardCloser {
  close: (taskId: string) => void;
}

const DELAYS_MS = [1_000, 10_000, 35_000];
const LAND_WAIT_MS = 10_000;
const MAX_LAND_WAITS = 180;

/**
 * Windows cannot say where a process works, but it refuses to rename a folder somebody is in: that refusal,
 * asked before anything is touched, is the answer.
 */
function refusesToMove(path: string): string | null {
  const probe = `${path}.closing`;
  try { renameSync(path, probe); } catch { return "un processo o un file aperto nella cartella"; }
  try { renameSync(probe, path); } catch (err) { return `la cartella è rimasta come ${probe}: ${(err as Error).message}`; }
  return null;
}

export function createCardCloser(deps: CardCloserDeps): CardCloser {
  const platform = deps.platform ?? process.platform;
  const delays = deps.delaysMs ?? DELAYS_MS;
  const pending = new Set<string>();

  const isClosed = (taskId: string): boolean => {
    const t = deps.db.query("SELECT status, archived FROM tasks WHERE id = ?").get(taskId) as { status: string; archived: number | null } | null;
    return !!t && (t.status === "done" || !!t.archived);
  };

  /** Every checkout the card worked in: its chat's and each attempt's. */
  const checkoutsOf = (taskId: string): ClosingWorktree[] => {
    const ids = new Set((deps.db.query(
      "SELECT t.worktree_id AS id FROM tasks c JOIN topics t ON t.id = c.assigned_topic_id WHERE c.id = ? " +
      "UNION SELECT worktree_id FROM task_attempts WHERE task_id = ?",
    ).all(taskId, taskId) as { id: string | null }[]).map((r) => r.id));
    return deps.worktrees().filter((w) => ids.has(w.id) && !w.archivedCheckoutRef && existsSync(w.absPath) && deps.isOurs(w.absPath));
  };

  async function removeCheckout(taskId: string, w: ClosingWorktree): Promise<string | null> {
    const repo = deps.repoOf(w);
    if (!repo) return "progetto sconosciuto";
    const folder: CleanupFolder = {
      id: w.id, path: w.absPath, repo, branch: w.branchName, closedCard: taskId,
      merged: w.mode === "branch" && await deps.branchMerged(w),
    };
    let why = deps.held(w) ?? await deps.gate.unsaved(folder) ?? (platform === "win32" ? refusesToMove(w.absPath) : null);
    if (why) return why;
    const gone = await deps.deleteWorktree(w.id, {
      deleteBranch: false,
      heldNow: async () => (why = deps.held(w)),
      takeFolder: async () => (why = await deps.gate.remove(folder)),
    });
    return gone && !existsSync(w.absPath) ? null : why ?? "la rimozione è stata rifiutata";
  }

  /** What stayed, one line each; empty when the card left nothing behind. */
  async function clean(taskId: string): Promise<string[]> {
    if (deps.isBusy(taskId)) return ["un turno dell'agente è ancora in corso"];
    await deps.teardownPreview(taskId).catch(() => undefined);
    const kept: string[] = [];
    for (const w of checkoutsOf(taskId)) {
      const why = await removeCheckout(taskId, w).catch((err: Error) => `lettura fallita: ${err.message}`);
      if (why) kept.push(`la copia di lavoro \`${w.absPath}\` resta: ${why}`);
    }
    await deps.gate.report();
    // The evidence outlives a checkout that stayed: whoever picks the work up may need it.
    if (kept.length > 0) return kept;
    const dir = cardEvidenceDir(taskId);
    if (!existsSync(dir)) return kept;
    const why = !deps.trash ? "nessun Cestino su questo sistema"
      : await deps.readProcessesInside(dir) ?? (platform === "win32" ? refusesToMove(dir) : null)
      ?? await removeCardEvidence({ db: deps.db, taskId, dir, attachmentsDir: cardAttachmentsDir(taskId), trash: deps.trash });
    if (why) kept.push(`la cartella di prova \`${dir}\` resta: ${why}`);
    return kept;
  }

  /** The `task-close` hook of this machine; a non-zero exit keeps the folders. */
  async function vetoOf(taskId: string): Promise<string | null> {
    if (!deps.hooks) return null;
    const first = checkoutsOf(taskId)[0];
    const verdict = await deps.hooks.run("task-close", {
      hook_event_name: "task-close", session_id: "", cwd: first?.absPath ?? "", task_id: taskId,
      worktree_paths: checkoutsOf(taskId).map((w) => w.absPath), evidence_dir: cardEvidenceDir(taskId),
    });
    return verdict.ok ? null : verdict.reason;
  }

  function after(ms: number, run: () => Promise<void>, taskId: string): void {
    const timer = setTimeout(() => {
      void run().catch((err) => { pending.delete(taskId); console.warn(`[card-close] ${taskId}`, err); });
    }, ms);
    timer.unref?.();
  }

  function schedule(taskId: string, attempt: number, waits: number, hooked: boolean): void {
    const landing = waits > 0;
    after(landing ? deps.landWaitMs ?? LAND_WAIT_MS : delays[attempt]!, async () => {
      // Reopened meanwhile: the folders are the card's again.
      if (!isClosed(taskId)) return void pending.delete(taskId);
      if (deps.landPending(taskId) && waits < MAX_LAND_WAITS) return schedule(taskId, attempt, waits + 1, hooked);
      const veto = hooked ? null : await vetoOf(taskId);
      const kept = veto ? [`le cartelle restano: l'hook \`task-close\` dice «${veto}»`] : await clean(taskId);
      if (kept.length > 0 && !veto && attempt + 1 < delays.length) return schedule(taskId, attempt + 1, 0, true);
      pending.delete(taskId);
      if (kept.length > 0) deps.note(taskId, `Pulizia alla chiusura:\n${kept.map((k) => `- ${k}`).join("\n")}`);
    }, taskId);
  }

  return {
    close: (taskId) => {
      if (pending.has(taskId)) return;
      pending.add(taskId);
      schedule(taskId, 0, 0, false);
    },
  };
}

/** What the closing of a card asks of the server, on top of what the rounds already take. */
export interface CardCloseDeps {
  /** The machine's lifecycle hooks, for `task-close`. */
  hooks?: LifecycleHookRunner;
  /** A land of this card is queued or running. */
  landPending?: (taskId: string) => boolean;
  /** Waits before each attempt of a card's close (tests shorten them). */
  closeDelaysMs?: number[];
}

/** What the worktree GC runner already knows: the closer judges a folder with the same facts as the rounds. */
export interface CardCloseRoadContext {
  git: GitRunner;
  platform: NodeJS.Platform;
  readSettings: () => GcSettings;
  repoOf: CardCloserDeps["repoOf"];
  isOurs: CardCloserDeps["isOurs"];
  sweepDeps: (population: GcRow[], settings: GcSettings) => Pick<SweepDeps, "branchStatus">;
  runningSubagentCwds: () => string[];
  topicsProcessRunsIn: (absPath: string) => boolean;
  /** Tells the board that a card changed. */
  announce: (taskId: string) => void;
}

export interface CardCloseRoad {
  closeCard: CardCloser["close"];
  /** Evidence folders of cards that closed while the server was down. */
  closeLeftovers: () => void;
}

export function createCardCloseRoad(deps: WorktreeGcDeps, ctx: CardCloseRoadContext): CardCloseRoad {
  const { platform, readSettings } = ctx;
  // No process list on Windows: the closer asks each folder whether it can be moved instead.
  const closeProcesses = deps.readProcesses ?? (platform === "win32" ? async () => [] : readOpenPaths);
  const closeGate = createCleanupGate({
    road: "card-close", db: deps.db, git: ctx.git, readProcesses: closeProcesses, reportDir: deps.reportDir, trash: deps.trash,
    held: () => readSettings().held ?? null,
    mode: () => readSettings().listOnly ? "list" : "saved",
  });
  const closer = createCardCloser({
    db: deps.db,
    worktrees: () => deps.worktreeStore.list() as GcRow[],
    repoOf: ctx.repoOf,
    isOurs: ctx.isOurs,
    gate: closeGate,
    branchMerged: async (w) => (await ctx.sweepDeps([w as GcRow], readSettings()).branchStatus(w as GcRow)) === "merged",
    held: (w) => {
      const cwds = [...ctx.runningSubagentCwds(), ...(deps.liveCwds?.() ?? [])];
      if (anyInsideDir(cwds, w.absPath, platform) || anyInsideDir(cwds, canonicalPath(w.absPath), platform)) return "un terminale o un agente lavora nella cartella";
      if (ctx.topicsProcessRunsIn(w.absPath)) return "uno script avviato da Topics gira nella cartella";
      return deps.externalActiveAt?.(w.absPath) ? "una sessione esterna lavora nella cartella" : null;
    },
    deleteWorktree: (id, opts) => deps.worktreeManager.delete(id, opts),
    trash: deps.trash,
    readProcessesInside: async (absPath) => {
      const read = await closeProcesses();
      if ("unread" in read) return `processi non leggibili: ${read.unread}`;
      const inside = read.find((p) => isInsideDir(p.cwd, absPath, platform) || isInsideDir(p.cwd, canonicalPath(absPath), platform));
      return inside ? `processo nella cartella: ${inside.command || "senza nome"}` : null;
    },
    isBusy: (taskId) => deps.isInFlight(taskId),
    landPending: (taskId) => deps.landPending?.(taskId) ?? false,
    teardownPreview: (taskId) => deps.previewTeardown(taskId),
    note: (taskId, message) => {
      try { deps.svc.addComment({ taskId, author: "system", content: message, once: true }); }
      catch (err) { console.warn("[card-close] comment failed", err); }
      ctx.announce(taskId);
    },
    hooks: deps.hooks,
    platform,
    delaysMs: deps.closeDelaysMs,
  });
  return {
    closeCard: closer.close,
    closeLeftovers: () => {
      const root = dirname(cardEvidenceDir("any"));
      if (!existsSync(root)) return;
      for (const id of readdirSync(root)) closer.close(id);
    },
  };
}
