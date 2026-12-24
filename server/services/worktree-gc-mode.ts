/** Whether the timed cleanup removes folders or only logs its plan (`worktree_gc_mode`). */
import { DEFAULT_WORKTREE_GC_MODE, WORKTREE_GC_MODES, type WorktreeGcMode } from "../../shared/worktree-settings";
import { getAppSettings, type AppSettings } from "./app-settings";

/** Setting, then `TOPICS_WORKTREE_GC_MODE`, then `list`. A value nobody knows never removes. */
export function resolveWorktreeGcMode(s: Pick<AppSettings, "worktreeGcMode"> = getAppSettings(), env: NodeJS.ProcessEnv = process.env): WorktreeGcMode {
  const raw = (s.worktreeGcMode ?? env.TOPICS_WORKTREE_GC_MODE ?? "").trim().toLowerCase();
  return (WORKTREE_GC_MODES as readonly string[]).includes(raw) ? (raw as WorktreeGcMode) : DEFAULT_WORKTREE_GC_MODE;
}
