/** Whether the timed cleanup removes folders or only logs its plan (`worktree_gc_mode`). */
import { Database } from "bun:sqlite";
import { DEFAULT_WORKTREE_GC_MODE, WORKTREE_GC_MODES, type WorktreeGcMode } from "../../shared/worktree-settings";
import { getAppSettings, type AppSettings } from "./app-settings";

/** Setting, then `TOPICS_WORKTREE_GC_MODE`, then `list`. A value nobody knows never removes. */
export function resolveWorktreeGcMode(s: Pick<AppSettings, "worktreeGcMode"> = getAppSettings(), env: NodeJS.ProcessEnv = process.env): WorktreeGcMode {
  const raw = (s.worktreeGcMode ?? env.TOPICS_WORKTREE_GC_MODE ?? "").trim().toLowerCase();
  return (WORKTREE_GC_MODES as readonly string[]).includes(raw) ? (raw as WorktreeGcMode) : DEFAULT_WORKTREE_GC_MODE;
}

/**
 * The same answer for a command that runs outside the server (the nightly
 * `scripts/worktree-orphans.ts`), read again at every call. A database that is
 * missing, older or unreadable may be hiding a `list`: it never removes, not even
 * when the environment says `remove`.
 */
export function worktreeGcModeOfDatabase(dbPath: string | null, env: NodeJS.ProcessEnv = process.env): WorktreeGcMode {
  if (!dbPath) return "list";
  try {
    const db = new Database(dbPath, { readonly: true });
    try {
      const row = db.prepare("SELECT worktree_gc_mode AS mode FROM app_settings LIMIT 1").get() as { mode: string | null } | null;
      return resolveWorktreeGcMode({ worktreeGcMode: row?.mode ?? null }, env);
    } finally {
      db.close();
    }
  } catch {
    return "list";
  }
}
