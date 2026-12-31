/**
 * THE ROOT PASS OF THE WORKTREE GC (change worktree-standard, T3): the part of a
 * pass that reads the DISK and git instead of the table.
 *
 *   1. scan `{root}/{slug}/{name}` and index `git worktree list` of the known repos;
 *   2. classify every folder and row (`worktree-root-gc.ts`, pure);
 *   3. register the orphans (a row appears; the sweep then judges them like any other);
 *   4. move the ghosts Topics made to the quarantine (24 h old, no `.git`, not
 *      listed by git, nobody inside, Topics' marker present), and delete what has
 *      been in quarantine for N days;
 *   5. unlock and prune what git lists whose folder is gone.
 *
 * The roots come from the caller and nowhere else: this module never adds a
 * root of its own (a hermetic caller once still scanned the real home).
 *
 * A row without a folder is not closed here: the sweep owns that, because
 * closing it also has to look at the task bound to it. This pass only counts it.
 */
import type { MoveToTrash } from "../../scripts/lib/git/trash";
import { existsSync } from "node:fs";
import type { GitRunner } from "../../scripts/lib/git/own-commits";
import {
  canonicalPath, countRoot, hasCreatorMarker, indexListedWorktrees, planRoot, projectOfFolder, pruneKnownRepos,
  quarantineGhostFolder, registerOrphan, scanWorktreeRoot, MIN_REMOVAL_AGE_MS,
  type KnownProject, type RegisterStore, type RootCounts, type RootEntry, type RootPlanEntry, type RootRow, type RootScan,
} from "./worktree-root-gc";
import { isInsideDir } from "../../scripts/lib/bundle/path-containment";
import { lockedByTopics, lockLiftRule, readLockOffDisk } from "./worktree-owner";
import { listQuarantine, markFolderOwned, purgeQuarantine, slugAndName } from "./worktree-root-ledger";
import { DEFAULT_WORKTREE_QUARANTINE_DAYS } from "../../shared/worktree-settings";

/** What the root pass reads of a stored worktree row: the real rows satisfy it, and so do the thin rows of a test bench. */
export interface StoredWorktree {
  id: string;
  projectId: string;
  absPath: string;
  branchName: string | null;
  status?: string;
  createdAt?: string;
  /** Who made the checkout (the store's `source`); absent = Topics. */
  source?: string;
}

export interface RootPassDeps {
  /**
   * The roots to scan, and ONLY these: the current one and the ones Topics used
   * before. Null when the host cannot name one (then there is no pass).
   */
  roots: () => { root: string; extraRoots: string[] } | null;
  /** Days a quarantined folder is kept before it goes to the Trash. */
  quarantineDays?: () => number;
  store: { list(): StoredWorktree[]; create?: RegisterStore["create"]; update?: RegisterStore["update"]; listNamesForProject?: RegisterStore["listNamesForProject"] };
  projects: () => KnownProject[];
  git: GitRunner;
  /** Somebody is in the folder, as of the pass's read; a string says who. */
  liveInside: (absPath: string) => boolean | string | null;
  /** The same question read again, right before a folder is moved or deleted; a string = it stays. */
  heldNow?: (absPath: string) => Promise<string | null>;
  log: (msg: string) => void;
  now?: () => number;
  /** `worktree_gc_mode = saved`: a folder without `.git` cannot prove it is saved, so nothing is quarantined, purged or pruned. */
  savedOnly?: () => boolean;
  /** The system's Trash: an expired quarantine goes there, and stays where there is none. */
  trash?: MoveToTrash;
  /** Told, on every read of git's lists, which worktrees carry a lock no rule lets Topics lift. */
  onLocks?: (lockedByOthers: Set<string>) => void;
  /** Days of silence after which a `claude-code:` session counts as over (the `worktree_abandon_days` setting). */
  abandonDays?: () => number;
}

export interface RootPassResult {
  scanMs: number;
  registered: number;
  /** Ghosts moved to the quarantine on this pass. */
  ghostsQuarantined: number;
  /** Quarantined folders moved to the Trash on this pass (older than the setting). */
  purged: number;
  pruned: number;
  /** Counts of what the scan found BEFORE acting. */
  found: RootCounts;
  plan: RootPlanEntry[];
}

function rowsOf(store: RootPassDeps["store"]): RootRow[] {
  return store.list().map((w) => {
    const created = Date.parse(w.createdAt ?? "");
    return {
      id: w.id, projectId: w.projectId, absPath: w.absPath, status: w.status as RootRow["status"],
      createdAtMs: Number.isFinite(created) ? created : Date.now(),
    };
  });
}

/** Everything a pass needs to know about the disk, read once. */
async function gather(deps: RootPassDeps) {
  const r = deps.roots();
  if (!r) return null;
  const now = (deps.now ?? Date.now)();
  const projects = deps.projects();
  const rows = rowsOf(deps.store);
  const roots = [r.root, ...r.extraRoots];
  const projectPaths = new Set(projects.map((p) => canonicalPath(p.path)));
  const scans: RootScan[] = roots.map((root) => scanWorktreeRoot(root, now, { projectPaths }));
  const scanned: RootEntry[] = scans.flatMap((s) => s.entries);
  const scanMs = scans.reduce((n, s) => n + s.ms, 0);
  const quarantineDays = deps.quarantineDays?.() ?? DEFAULT_WORKTREE_QUARANTINE_DAYS;
  const { listed, repoPaths, byRepo } = await indexListedWorktrees(deps.git, projects);
  // Locked by others = every lock the rule does not lift: foreign prefixes always,
  // a `claude-code:` lock until its session is over and nothing would be lost.
  const mayLift = lockLiftRule(deps.git, deps.abandonDays ?? (() => 7));
  const others = new Set<string>();
  for (const w of [...byRepo.values()].flat()) {
    if (w.locked && !lockedByTopics(w) && !(await mayLift(w).catch(() => false))) others.add(canonicalPath(w.path));
  }
  // A repository git could not list (git older than 2.36 has no `-z`, a timeout):
  // its rows' locks are read off the disk, and a lock nobody can read keeps the row.
  const repoOf = new Map(projects.map((p) => [p.id, canonicalPath(p.path)]));
  for (const row of rows) {
    const repo = repoOf.get(row.projectId);
    if (!repo || byRepo.has(repo)) continue;
    const w = readLockOffDisk(row.absPath);
    if (!w || (w.locked && !lockedByTopics(w) && !(await mayLift(w).catch(() => false)))) others.add(canonicalPath(row.absPath));
  }
  deps.onLocks?.(others);
  const plan = planRoot({
    root: r.root, extraRoots: r.extraRoots, rows, scanned, listed, repoPaths,
    folderPresent: (p) => existsSync(p),
    liveInside: deps.liveInside,
    projectOf: (e) => projectOfFolder(e, projects, listed),
    creatorMarked: (e) => hasCreatorMarker(e, projects),
    now,
    checkouts: scans.flatMap((s) => s.checkouts),
    quarantined: roots.flatMap((root) => listQuarantine(root)),
    quarantineDays,
  });
  return { r, roots, rows, scanned, scanMs, listed, byRepo, plan, projects, quarantineDays, now, others };
}

/** The classification only, nothing acted on: what the preview and `--check` show. */
export async function previewRoot(deps: RootPassDeps): Promise<{ plan: RootPlanEntry[]; scanMs: number; counts: RootCounts } | null> {
  const g = await gather(deps);
  return g ? { plan: g.plan, scanMs: g.scanMs, counts: countRoot(g.plan) } : null;
}

export async function runRootPass(deps: RootPassDeps): Promise<RootPassResult | null> {
  const g = await gather(deps);
  if (!g) return null;
  const found = countRoot(g.plan);
  let registered = 0;
  let ghostsQuarantined = 0;
  // Every row Topics holds inside one of its roots leaves its marker: if the row
  // is ever lost, the folder can still prove it was Topics'.
  for (const row of g.rows) {
    const root = g.roots.find((x) => slugAndName(x, row.absPath));
    if (root) markFolderOwned(root, row.absPath, { worktreeId: row.id, projectId: row.projectId });
  }
  const scannedByPath = new Map(g.scanned.map((e) => [canonicalPath(e.absPath), e]));
  for (const p of g.plan) {
    try {
      if (p.action === "register" && p.projectId && deps.store.create && deps.store.update && deps.store.listNamesForProject) {
        const entry = scannedByPath.get(p.absPath);
        if (!entry) continue;
        const listedEntry = g.listed.get(p.absPath)?.entry ?? null;
        const head = listedEntry ? null : await headBranchOf(deps.git, entry.absPath);
        const row = registerOrphan({ create: deps.store.create, update: deps.store.update, listNamesForProject: deps.store.listNamesForProject }, entry, p.projectId, listedEntry, head);
        registered++;
        deps.log(`[worktree-gc] cartella orfana registrata: ${p.absPath} (riga ${row.id})`);
      } else if (p.action === "quarantine" && !deps.savedOnly?.()) {
        // Re-asked at the last moment: somebody may have walked in since the scan.
        if (deps.liveInside(p.absPath) || await deps.heldNow?.(p.absPath)) continue;
        const root = g.roots.find((x) => isInsideDir(p.absPath, canonicalPath(x)));
        const to = root ? quarantineGhostFolder(root, p.absPath, new Date(g.now)) : null;
        if (to) {
          ghostsQuarantined++;
          deps.log(`[worktree-gc] ghost folder moved to quarantine: ${p.absPath} -> ${to}`);
        }
      }
    } catch (err) {
      deps.log(`[worktree-gc] passata sulla radice, ${p.absPath}: ${(err as Error)?.message ?? err}`);
    }
  }
  if (deps.savedOnly?.()) return { scanMs: g.scanMs, registered, ghostsQuarantined, purged: 0, pruned: 0, found, plan: g.plan };
  let purged = 0;
  const { trash } = deps;
  if (trash) for (const root of g.roots) purged += await purgeQuarantine(root, g.quarantineDays, g.now, async (p) => (await trash(p)).ok, deps.heldNow).catch(() => 0);
  if (purged) deps.log(`[worktree-gc] ${purged} quarantined folders moved to the Trash after ${g.quarantineDays} days`);
  const lifted = new Set<string>();
  const pruned = await pruneKnownRepos(deps.git, g.byRepo, new Set(g.rows.map((r) => canonicalPath(r.absPath))), lifted).catch(() => 0);
  // A lock lifted here no longer holds its row: the sweep of this same pass closes it.
  if (lifted.size) deps.onLocks?.(new Set([...g.others].filter((p) => !lifted.has(p))));
  return { scanMs: g.scanMs, registered, ghostsQuarantined, purged, pruned, found, plan: g.plan };
}

/** `git rev-parse --abbrev-ref HEAD` of a folder: the branch, or null when HEAD is detached or git cannot say. */
async function headBranchOf(git: GitRunner, absPath: string): Promise<string | null> {
  const r = await git(absPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const name = r.stdout.trim();
  return r.code === 0 && name && name !== "HEAD" ? name : null;
}

/** A stored row as the foreign pass reads it: with its mode, so the HEAD check knows what it is looking at. */
type ForeignRow = StoredWorktree & { mode: "branch" | "reuse" | "detached" };

export interface ForeignDeps {
  /** The row's folder is outside Topics' roots. */
  isForeign: (absPath: string) => boolean;
  /** What the row's folder holds is on main (its HEAD, not only its stored branch) and the tree is clean. */
  mergedAndClean: (row: ForeignRow) => Promise<boolean>;
  /** A live session, a running turn, or a task still active holds the row. */
  held: (row: { id: string; absPath: string }) => boolean;
  /** Why the folder must stay for its own ignored files (`scripts/lib/git/own-ignored-file.ts`), or null. */
  ownIgnored: (row: ForeignRow) => Promise<string | null>;
  /** Why somebody still holds the folder, read right before it goes, or null. */
  heldNow?: (row: ForeignRow) => Promise<string | null>;
  /** Told when a merged, clean row stays anyway: the plan shows the reason. */
  onKept?: (id: string, reason: string) => void;
  remove: (id: string) => Promise<boolean>;
  log: (msg: string) => void;
}

/**
 * `gc_foreign = merged`: the adopted worktrees (made by another tool) whose branch
 * is merged into main and whose tree is clean, nobody inside, older than 24 h. The
 * default is `merged`; with an explicit `off` this never runs. The branch is never touched, and git
 * itself refuses a dirty or locked folder.
 */
export async function removeMergedForeign(rows: readonly ForeignRow[], d: ForeignDeps, now: number = Date.now()): Promise<number> {
  let removed = 0;
  for (const w of rows) {
    if (w.status !== "ready" || !d.isForeign(w.absPath)) continue;
    const age = now - Date.parse(w.createdAt ?? "");
    if (!Number.isFinite(age) || age < MIN_REMOVAL_AGE_MS) continue;
    try {
      if (d.held(w)) continue;
      if (!(await d.mergedAndClean(w))) continue;
      // `git worktree remove` deletes ignored files without a word: check before, every time.
      const own = await d.ownIgnored(w)
        ?? await d.heldNow?.(w);
      if (own) { d.onKept?.(w.id, own); d.log(`[worktree-gc] worktree esterno ${w.absPath} tenuto: ${own}`); continue; }
      if (await d.remove(w.id)) { removed++; d.log(`[worktree-gc] worktree esterno già su main, rimosso: ${w.absPath}`); }
    } catch (err) {
      d.log(`[worktree-gc] worktree esterno ${w.absPath}: ${(err as Error)?.message ?? err}`);
    }
  }
  return removed;
}
