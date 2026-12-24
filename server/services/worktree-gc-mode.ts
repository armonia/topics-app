/** What the timed cleanup may do (`worktree_gc_mode`): list its plan, remove what is saved in full, or act on the whole plan. */
import { DEFAULT_WORKTREE_GC_MODE, WORKTREE_GC_MODES, type WorktreeGcMode } from "../../shared/worktree-settings";
import { readAppSettings, type AppSettings } from "./app-settings";

type Stored = Partial<Pick<AppSettings, "worktreeGcMode">>;

/** The stored setting, or `list` when it cannot be read: a failed read is not "never set", so neither the env nor the default decides. */
function storedMode(): Stored {
  try { return readAppSettings(); } catch { return { worktreeGcMode: "list" }; }
}

/** Setting, then `TOPICS_WORKTREE_GC_MODE`, then the default. A value nobody knows never removes. */
export function resolveWorktreeGcMode(s: Stored = storedMode(), env: NodeJS.ProcessEnv = process.env): WorktreeGcMode {
  const raw = (s.worktreeGcMode ?? env.TOPICS_WORKTREE_GC_MODE ?? "").trim().toLowerCase();
  if (raw === "") return DEFAULT_WORKTREE_GC_MODE;
  return (WORKTREE_GC_MODES as readonly string[]).includes(raw) ? (raw as WorktreeGcMode) : "list";
}

/** The change lets the cleanup remove more than it does now. The modes IN FORCE are compared: clearing a `list` falls back to the default, which removes. */
export function worktreeGcModeLoosens(before: Stored, after: Stored, env: NodeJS.ProcessEnv = process.env): boolean {
  const reach = (s: Stored) => WORKTREE_GC_MODES.indexOf(resolveWorktreeGcMode(s, env));
  return reach(after) > reach(before);
}
