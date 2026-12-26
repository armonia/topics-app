/**
 * THE EXTRA PASSES OF THE WORKTREE GC (change worktree-standard, T3 and T4):
 * the cap per project, the removal of merged foreign worktrees, and the preview.
 *
 * They are written against `PassesCtx`, a small set of closures the runner
 * builds from its own state, so this file owns the logic and the runner keeps
 * the wiring (and stays under the size gate).
 */
import type { GcForeignMode } from "../../shared/worktree-settings";
import { normalizeKeepReason, type GcWorktree, type TaskStatus, type WorktreeGcSummary } from "./worktree-gc";
import { planOverCap } from "./worktree-cap";
import { planSweep, weighFolders, type PlannedOutcome } from "./worktree-gc-dryrun";
import { previewRoot, removeMergedForeign, type RootPassDeps } from "./worktree-gc-root-pass";
import { canonicalPath, type RootPlanEntry } from "./worktree-root-gc";

/** The worktree settings a pass reads (Settings > Worktrees). */
export interface GcSettings {
  abandonDays: number;
  gcForeign: GcForeignMode;
  maxPerProject: number;
  /** Days a quarantined ghost folder is kept; absent = the default. */
  quarantineDays?: number;
  /** Work out the plan and log it, remove nothing. */
  listOnly?: boolean;
  /** Remove only what is saved in full (`worktree-gc-saved.ts`); neither this nor `listOnly` = the whole plan. */
  savedOnly?: boolean;
  /** Why the round may only list although nobody chose `list` (switched off, first round). */
  held?: string | null;
  /** Nobody has been told about the cleanup yet: this round lists and tells. */
  firstRound?: boolean;
}

/** A row as the passes see it. */
export interface GcRow {
  id: string;
  projectId: string;
  absPath: string;
  archivedCheckoutRef?: string;
  branchName: string | null;
  mode: "branch" | "reuse" | "detached";
  status?: string;
  createdAt?: string;
  source?: string;
}

/** The preview of a pass: nothing is written, every folder and row gets a class, an action and a weight. */
export interface GcPlan {
  entries: Array<RootPlanEntry & { planned: PlannedOutcome | null }>;
  scanMs: number;
  /** Projects over their cap. */
  overCap: Array<{ projectId: string; count: number; max: number }>;
  settings: GcSettings;
  /** Branches with no worktree whose pull request is merged and holds them: a `remove` pass deletes them. */
  branches?: Array<{ repoPath: string; branch: string; pr: number; projectId: string | null }>;
}

export interface PassesCtx {
  readSettings: () => GcSettings;
  rows: () => GcRow[];
  isOurs: (absPath: string) => boolean;
  folderPresent: (absPath: string) => boolean;
  taskOf: (worktreeId: string) => { taskId: string; status: TaskStatus; archived: boolean } | { taskId: null };
  isInFlight: (taskId: string) => boolean;
  liveInside: (absPath: string) => boolean;
  /** Reads who is where once, for the pass that starts. */
  refreshHolders: () => Promise<void>;
  /** Why the folder stays as of that read: the preview's stand-in for the question the real pass asks again. */
  heldAsRead: (absPath: string, rowId: string) => string | null;
  /** In `saved` mode, why the folder is not saved in full: the preview's question, no trace left. */
  unsavedInPreview: (row: { id: string; absPath: string }) => Promise<string | null>;
  /** A preview or a script of Topics is running in this worktree. */
  busyInside: (wt: GcRow) => boolean;
  slim: (absPath: string) => Promise<unknown>;
  /** One worktree through the full safety contract, with the real effects. */
  sweepOne: (wt: GcWorktree, settings: GcSettings) => Promise<WorktreeGcSummary>;
  /** The dry-run dependencies of the whole sweep, for the preview. */
  previewDeps: (population: GcRow[], settings: GcSettings) => Parameters<typeof planSweep>[0];
  population: (opts: { repair: boolean }) => Promise<GcRow[]>;
  rootDeps: () => RootPassDeps;
  canScanRoot: () => boolean;
  removeForeign: Parameters<typeof removeMergedForeign>[1];
}

const asGc = (w: GcRow): GcWorktree => ({ id: w.id, projectId: w.projectId, absPath: w.absPath, branchName: w.branchName, mode: w.mode, source: w.source, createdAt: w.createdAt });

/**
 * Over the cap: slim the checkouts nobody is in, then try the oldest ones against
 * the full safety contract until the project is back at the cap. The cap never
 * loosens the contract: a worktree the sweep would keep stays. Returns how many
 * checkouts went.
 */
export async function capPass(ctx: PassesCtx, projectId?: string): Promise<number> {
  const settings = ctx.readSettings();
  const rows = ctx.rows();
  // The cheap question first: a create asks for one project, and most are under the cap.
  if (projectId && rows.filter((w) => w.projectId === projectId && w.status !== "error" && ctx.isOurs(w.absPath) && ctx.folderPresent(w.absPath)).length <= settings.maxPerProject) return 0;
  // The expensive question ("is a task working here, is somebody inside?") is
  // asked only for rows of a project that is over the cap: the others never
  // produce a plan, and it was one SQL read per row of every project on the loop
  // (card 63b071f3).
  const inRootOf = new Map(rows.map((w) => [w.id, ctx.isOurs(w.absPath) && ctx.folderPresent(w.absPath)] as const));
  const counted = new Map<string, number>();
  for (const w of rows) if (inRootOf.get(w.id) && w.status !== "error") counted.set(w.projectId, (counted.get(w.projectId) ?? 0) + 1);
  const overCap = (id: string) => (counted.get(id) ?? 0) > settings.maxPerProject;
  if ([...counted.keys()].some(overCap)) await ctx.refreshHolders();
  const plans = planOverCap(rows.map((w) => {
    let exempt = false;
    if (inRootOf.get(w.id) && overCap(w.projectId)) {
      const t = ctx.taskOf(w.id);
      const working = t.taskId !== null && (t.status === "in_progress" || ctx.isInFlight(t.taskId));
      exempt = working || ctx.liveInside(w.absPath);
    }
    return {
      id: w.id, projectId: w.projectId, status: (w.status ?? "ready") as "pending" | "ready" | "error",
      createdAtMs: Date.parse(w.createdAt ?? "") || 0,
      inRoot: inRootOf.get(w.id) === true,
      exempt,
    };
  }), settings.maxPerProject).filter((p) => !projectId || p.projectId === projectId);

  let freed = 0;
  const byId = new Map(rows.map((w) => [w.id, w]));
  for (const plan of plans) {
    const candidates = plan.reap.map((id) => byId.get(id)).filter((w): w is GcRow => !!w);
    for (const w of candidates) {
      if (!settings.savedOnly && !ctx.busyInside(w)) { try { await ctx.slim(w.absPath); } catch { /* best effort: slimming is a courtesy */ } }
    }
    let goneHere = 0;
    for (const w of candidates) {
      if (goneHere >= plan.excess) break;
      const s = await ctx.sweepOne(asGc(w), settings);
      goneHere += s.reaped + s.freed + s.abandoned + s.unbound;
    }
    freed += goneHere;
  }
  return freed;
}

/** `gc_foreign = merged`: adopted worktrees already on main, clean and idle, are removed (the folder, never the branch). */
export function foreignPass(ctx: PassesCtx): Promise<number> {
  return removeMergedForeign(ctx.rows(), ctx.removeForeign);
}

const goes = (e: GcPlan["entries"][number]): boolean => e.planned && e.action === "judge"
  ? e.planned.action !== "keep" && e.planned.action !== "error"
  : e.action === "quarantine" || e.action === "purge" || e.action === "close-row";

/** The folders a plan would take away. */
export const plannedToGo = (plan: GcPlan): string[] => plan.entries.filter((e) => goes(e) && e.action !== "close-row").map((e) => e.absPath);

/** A list-only pass: the plan, logged, in the shape of a pass that kept everything. */
export function listOnlySummary(plan: GcPlan): WorktreeGcSummary & { listOnly: true } {
  const keptReasons: Record<string, number> = {};
  for (const e of plan.entries) {
    const reason = goes(e) ? "solo elenco: si toglierebbe" : normalizeKeepReason(e.planned?.reason || e.reason);
    keptReasons[reason] = (keptReasons[reason] ?? 0) + 1;
    if (goes(e)) console.log(`[worktree-gc] list only, would go: ${e.absPath} (${e.action === "judge" ? e.planned!.action : e.action})`);
  }
  const total = plan.entries.length;
  console.log(`[worktree-gc] list only: ${plan.entries.filter(goes).length} of ${total} would go, nothing removed`);
  return {
    total, kept: total, keptReasons, reaped: 0, archived: 0, abandoned: 0, unbound: 0, freed: 0,
    residueCommitted: 0, slimmed: 0, slimmedBytes: 0, errors: 0, listOnly: true,
  };
}

/** The preview: the real decision code over every folder and row, effects stubbed, nothing written. */
export async function previewPass(ctx: PassesCtx, opts: { weigh?: boolean } = {}): Promise<GcPlan> {
  const settings = ctx.readSettings();
  await ctx.refreshHolders();
  const heldNow = async (w: { id: string; absPath: string }) => ctx.heldAsRead(w.absPath, w.id) ?? (settings.savedOnly ? ctx.unsavedInPreview(w) : null);
  const scanned = ctx.canScanRoot() ? await previewRoot(ctx.rootDeps()) : null;
  const population = await ctx.population({ repair: false });
  const outcomes = await planSweep({ ...ctx.previewDeps(population, settings), heldNow }, population.map(asGc));
  // The foreign pass (gc_foreign = merged) in the plan: the same function as the
  // real one, with removal swapped for a "yes" that records the id. Without it
  // the plan showed `keep` on entries the real pass then removes.
  const foreignPlanned = new Set<string>();
  const foreignKept = new Map<string, string>();
  if (settings.gcForeign === "merged") {
    await removeMergedForeign(ctx.rows(), {
      ...ctx.removeForeign,
      heldNow,
      remove: async (id) => { foreignPlanned.add(id); return true; },
      onKept: (id, reason) => { foreignKept.set(id, reason); },
      log: () => undefined,
    });
  }
  for (const [id, reason] of foreignKept) outcomes.set(id, { action: "keep", reason, slim: false });
  for (const id of foreignPlanned) outcomes.set(id, { action: "reap", reason: "foreign worktree already on main, clean, nobody inside", slim: false });
  const idByPath = new Map([...ctx.rows(), ...population].map((w) => [canonicalPath(w.absPath), w.id]));
  const base: RootPlanEntry[] = scanned?.plan ?? population.map((w) => ({
    cls: "tracked", action: "judge", reason: "judged by the sweep",
    absPath: canonicalPath(w.absPath), projectId: w.projectId, rowId: w.id, bytes: null,
  }));
  const entries = base.map((e) => {
    const id = idByPath.get(e.absPath);
    // The root pass leaves these alone in `saved` mode: a folder without `.git` cannot prove it is saved.
    if (settings.savedOnly && (e.action === "quarantine" || e.action === "purge")) return { ...e, action: "inventory" as const, reason: `saved only: ${e.reason}`, planned: null };
    return { ...e, planned: (id ? outcomes.get(id) : undefined) ?? null };
  });
  if (opts.weigh) {
    const sizes = await weighFolders(entries.filter((e) => ctx.folderPresent(e.absPath)).map((e) => e.absPath));
    for (const e of entries) e.bytes = sizes.get(e.absPath) ?? null;
  }
  const counts = new Map<string, number>();
  for (const w of ctx.rows()) {
    if (w.status !== "error" && ctx.isOurs(w.absPath)) counts.set(w.projectId, (counts.get(w.projectId) ?? 0) + 1);
  }
  const overCap = [...counts]
    .filter(([, n]) => n > settings.maxPerProject)
    .map(([projectId, count]) => ({ projectId, count, max: settings.maxPerProject }));
  return { entries, scanMs: scanned?.scanMs ?? 0, overCap, settings };
}
