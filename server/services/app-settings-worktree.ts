/**
 * Resolvers of the worktree, owner-name, ask-class and command-cap settings,
 * split out of `app-settings.ts` to keep it readable. Not re-exported from there:
 * that would be an import cycle, so callers import this module directly.
 */
import { getAppSettings } from "./app-settings";
import { normalizeWorktreeRoot } from "../lib/worktree-root-setting";
import { parseReservedAskClasses, type AskClass } from "../../shared/ask-class";
import { parseOwnerNames } from "../../shared/waits-on-person";
import {
  CARGO_TARGET_MODES,
  DEFAULT_CARGO_TARGET_MODE,
  DEFAULT_GC_FOREIGN_MODE,
  DEFAULT_WORKTREE_ABANDON_DAYS,
  DEFAULT_WORKTREE_DISK_FLOOR_GB,
  DEFAULT_WORKTREE_MAX_PER_PROJECT,
  DEFAULT_WORKTREE_QUARANTINE_DAYS,
  GC_FOREIGN_MODES,
  CLAUDE_WORKTREE_HOOK_MODES,
  DEFAULT_CLAUDE_WORKTREE_HOOK_MODE,
  type ClaudeWorktreeHookMode,
  WORKTREE_ABANDON_DAYS_RANGE,
  WORKTREE_QUARANTINE_DAYS_RANGE,
  WORKTREE_DISK_FLOOR_RANGE,
  WORKTREE_MAX_PER_PROJECT_RANGE,
  clampInto,
  type CargoTargetMode,
  type GcForeignMode,
} from "../../shared/worktree-settings";

// ---------------------------------------------------------------------------
// Worktree settings (change worktree-standard, T1). Like `resolveTurnCheckpoints
// Enabled`, none has an env fallback: they are machine preferences taken from
// one form. The one exception, `TOPICS_WORKTREES_DIR`, is the root's own
// override and is applied by `worktreeRootDir`, which exists for test isolation.
// ---------------------------------------------------------------------------

/**
 * The root chosen in Settings, or null for "the default". A value written by
 * hand that is not an absolute folder outside the temp areas is ignored, never
 * promoted: creating checkouts in a surprising place is worse than creating
 * them where they always were.
 */
export function resolveWorktreeRootSetting(s = getAppSettings()): string | null {
  const raw = s.worktreeRoot;
  if (raw == null || raw.trim() === "") return null;
  return normalizeWorktreeRoot(raw);
}

export function resolveWorktreeMaxPerProject(s = getAppSettings()): number {
  return clampInto(s.worktreeMaxPerProject, WORKTREE_MAX_PER_PROJECT_RANGE, DEFAULT_WORKTREE_MAX_PER_PROJECT);
}

/** Free GB under which the dispatcher stops admitting cards (replaces the old constant, which is now the default). */
export function resolveWorktreeDiskFloorGb(s = getAppSettings()): number {
  return clampInto(s.worktreeDiskFloorGb, WORKTREE_DISK_FLOOR_RANGE, DEFAULT_WORKTREE_DISK_FLOOR_GB);
}

export function resolveCargoTargetMode(s = getAppSettings()): CargoTargetMode {
  const raw = (s.cargoTargetMode ?? "").trim().toLowerCase();
  return (CARGO_TARGET_MODES as readonly string[]).includes(raw) ? (raw as CargoTargetMode) : DEFAULT_CARGO_TARGET_MODE;
}

/** An unknown or empty value falls back to the default (`merged`); only an explicit `off` looks without acting. */
export function resolveGcForeign(s = getAppSettings()): GcForeignMode {
  const raw = (s.gcForeign ?? "").trim().toLowerCase();
  return (GC_FOREIGN_MODES as readonly string[]).includes(raw) ? (raw as GcForeignMode) : DEFAULT_GC_FOREIGN_MODE;
}

/** The names a waits line may carry; empty = none declared. */
export function resolveOwnerNames(s = getAppSettings()): string[] {
  return parseOwnerNames(s.ownerNames);
}

/** The ask classes the install reserves; empty = a `human_ask` needs no class. */
export function resolveReservedAskClasses(s = getAppSettings()): AskClass[] {
  return parseReservedAskClasses(s.reservedAskClasses);
}

/** Minutes a background command may run: the setting, else 10. 0 = no cap. */
export const DEFAULT_COMMAND_MAX_MINUTES = 10;
export function resolveCommandMaxMinutes(s = getAppSettings()): number {
  const n = s.commandMaxMinutes;
  if (n == null || !Number.isFinite(n) || n < 0) return DEFAULT_COMMAND_MAX_MINUTES;
  return Math.min(Math.floor(n), 24 * 60);
}

export function resolveWorktreeQuarantineDays(s = getAppSettings()): number {
  return clampInto(s.worktreeQuarantineDays, WORKTREE_QUARANTINE_DAYS_RANGE, DEFAULT_WORKTREE_QUARANTINE_DAYS);
}

/** Setting, then `TOPICS_WORKTREE_ABANDON_DAYS` (the old knob), then 7. */
export function resolveWorktreeAbandonDays(s = getAppSettings(), env: NodeJS.ProcessEnv = process.env): number {
  if (s.worktreeAbandonDays != null) {
    return clampInto(s.worktreeAbandonDays, WORKTREE_ABANDON_DAYS_RANGE, DEFAULT_WORKTREE_ABANDON_DAYS);
  }
  const fromEnv = env.TOPICS_WORKTREE_ABANDON_DAYS;
  if (fromEnv != null && fromEnv.trim() !== "" && Number.isFinite(Number(fromEnv))) {
    return clampInto(Number(fromEnv), WORKTREE_ABANDON_DAYS_RANGE, DEFAULT_WORKTREE_ABANDON_DAYS);
  }
  return DEFAULT_WORKTREE_ABANDON_DAYS;
}

/**
 * The worktree hooks of the Claude sessions Topics launches. Unlike `gcForeign`
 * the default is ON: the hook only decides WHERE a worktree is born (under the
 * root, where the cleanup sees it, instead of inside the project's checkout),
 * removes nothing it did not archive, and still creates the worktree when the
 * server is down. Only an explicit `off` turns it off.
 */
export function resolveClaudeWorktreeHooks(s = getAppSettings()): ClaudeWorktreeHookMode {
  const raw = (s.claudeWorktreeHooks ?? "").trim().toLowerCase();
  return (CLAUDE_WORKTREE_HOOK_MODES as readonly string[]).includes(raw) ? (raw as ClaudeWorktreeHookMode) : DEFAULT_CLAUDE_WORKTREE_HOOK_MODE;
}
