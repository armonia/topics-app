/** What the timed cleanup may do (`worktree_gc_mode`): list its plan, remove what is saved in full, or act on the whole plan. */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_WORKTREE_GC_MODE, WORKTREE_GC_MODES, type WorktreeGcMode } from "../../shared/worktree-settings";
import { readAppSettings, type AppSettings } from "./app-settings";
import { idleSweepOffReason } from "./worktree-idle-sweep";

type Stored = Partial<Pick<AppSettings, "worktreeGcMode">>;

/** The stored setting, or `list` when it cannot be read: a failed read is not "never set", so neither the env nor the default decides. */
function storedMode(): Stored {
  try { return readAppSettings(); } catch { return { worktreeGcMode: "list" }; }
}

const clean = (raw: string | null | undefined) => (raw ?? "").trim().toLowerCase();

/** `list` wherever it is written; else the setting, then `TOPICS_WORKTREE_GC_MODE`, then the default. A value nobody knows never removes. */
export function resolveWorktreeGcMode(s: Stored = storedMode(), env: NodeJS.ProcessEnv = process.env): WorktreeGcMode {
  const fromEnv = clean(env.TOPICS_WORKTREE_GC_MODE);
  if (fromEnv === "list") return "list";
  const raw = s.worktreeGcMode == null ? fromEnv : clean(s.worktreeGcMode);
  if (raw === "") return DEFAULT_WORKTREE_GC_MODE;
  return (WORKTREE_GC_MODES as readonly string[]).includes(raw) ? (raw as WorktreeGcMode) : "list";
}

/**
 * The change lets the cleanup remove more than it does now. The modes IN FORCE are compared: clearing a `list` falls
 * back to the default, which removes. Compared without the environment too: a `remove` stored under an environment
 * that says `list` would wake up the day that variable goes.
 */
export function worktreeGcModeLoosens(before: Stored, after: Stored, env: NodeJS.ProcessEnv = process.env): boolean {
  const reach = (s: Stored, e: NodeJS.ProcessEnv) => WORKTREE_GC_MODES.indexOf(resolveWorktreeGcMode(s, e));
  return [env, {}].some((e) => reach(after, e) > reach(before, e));
}

/** Said once, by the server, after the notice is in the app. Until then nothing is removed in `saved`. */
const ANNOUNCED_FILE = "announced.json";
/** The mode the server's own environment asks for: the nightly command runs in another one and cannot see it. */
const SERVER_ENV_FILE = "server-env.json";
/** From the notice to the first folder that goes, counted from the time on disk: a restart neither restarts it nor shortens it. */
const NOTICE_WAIT_MS = 24 * 60 * 60_000;

function writeState(dir: string, name: string, value: unknown): void {
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `${name}.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(value)}\n`);
  renameSync(tmp, join(dir, name));
}

export function markAnnounced(dir: string, facts: { folders: number; bytes: number }, now: number = Date.now()): void {
  writeState(dir, ANNOUNCED_FILE, { at: new Date(now).toISOString(), ...facts });
}

/** Told, on a system without a Trash, that nothing goes. It opens no way: a Trash that appears later gets its own notice. */
const NO_TRASH_FILE = "announced-no-trash.json";
export const toldNoTrash = (dir: string): boolean => existsSync(join(dir, NO_TRASH_FILE));
export const markNoTrash = (dir: string): void => writeState(dir, NO_TRASH_FILE, { at: new Date().toISOString() });

/** Written at every boot of the server that runs the cleanup. */
export function recordServerEnvMode(dir: string, env: NodeJS.ProcessEnv = process.env): void {
  writeState(dir, SERVER_ENV_FILE, { mode: clean(env.TOPICS_WORKTREE_GC_MODE) || null });
}

/** `never`: the person has not been told. `lately`: told less than a day ago, or in the future of a clock set back. */
export function announcement(dir: string, now: number = Date.now()): "never" | "lately" | "done" {
  try {
    const at = Date.parse((JSON.parse(readFileSync(join(dir, ANNOUNCED_FILE), "utf8")) as { at: string }).at);
    if (!Number.isFinite(at)) return "never";
    return now - at < NOTICE_WAIT_MS ? "lately" : "done";
  } catch { return "never"; }
}

function serverEnvSaysList(dir: string): boolean {
  const file = join(dir, SERVER_ENV_FILE);
  if (!existsSync(file)) return false;
  // There and unreadable: it may be hiding a `list`.
  try { return (JSON.parse(readFileSync(file, "utf8")) as { mode?: unknown }).mode === "list"; } catch { return true; }
}

export interface CleanupMode {
  /** What this round may do now. */
  mode: WorktreeGcMode;
  /** What was chosen, or the default: the rule a preview judges by. */
  chosen: WorktreeGcMode;
  /** Why `mode` is narrower than `chosen`. */
  held: string | null;
  /** Nobody has been told yet: this round lists, and the server tells. */
  firstRound: boolean;
}

/** The mode in force for a timed round, asked again before every folder. `dir`: the cleanup's folder (`sweepReportDir`). */
export function cleanupMode(dir: string, chosen: WorktreeGcMode = resolveWorktreeGcMode(), env: NodeJS.ProcessEnv = process.env, now: number = Date.now()): CleanupMode {
  const list = (held: string | null, firstRound = false): CleanupMode => ({ mode: "list", chosen, held, firstRound });
  if (chosen === "list") return list(null);
  const off = idleSweepOffReason(env, dir);
  if (off) return list(off);
  if (serverEnvSaysList(dir)) return list("TOPICS_WORKTREE_GC_MODE=list nell'ambiente del server");
  if (chosen === "saved") {
    const told = announcement(dir, now);
    if (told !== "done") return list("primo giro: avvisa, e per 24 ore elenca soltanto", told === "never");
  }
  return { mode: chosen, chosen, held: null, firstRound: false };
}
