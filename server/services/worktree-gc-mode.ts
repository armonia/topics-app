/** Whether the timed cleanup removes folders or only logs its plan (`worktree_gc_mode`). */
import { DEFAULT_WORKTREE_GC_MODE, WORKTREE_GC_MODES, type WorktreeGcMode } from "../../shared/worktree-settings";
import { readAppSettings, type AppSettings } from "./app-settings";

/** The stored setting, or `list` when it cannot be read: a failed read is not "never set", so the env does not decide. */
function storedMode(): Pick<AppSettings, "worktreeGcMode"> {
  try { return readAppSettings(); } catch { return { worktreeGcMode: "list" }; }
}

/** Setting, then `TOPICS_WORKTREE_GC_MODE`, then `list`. A value nobody knows never removes. */
export function resolveWorktreeGcMode(s: Pick<AppSettings, "worktreeGcMode"> = storedMode(), env: NodeJS.ProcessEnv = process.env): WorktreeGcMode {
  const raw = (s.worktreeGcMode ?? env.TOPICS_WORKTREE_GC_MODE ?? "").trim().toLowerCase();
  return (WORKTREE_GC_MODES as readonly string[]).includes(raw) ? (raw as WorktreeGcMode) : DEFAULT_WORKTREE_GC_MODE;
}
