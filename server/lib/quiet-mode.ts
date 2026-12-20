/**
 * QUIET MODE: a server that acts on nothing outside itself (MACHINE-27,
 * `openspec/changes/nodo-principale-a-mano`).
 *
 * Why it exists. The dry run F0.2 started a real copy of the production DB on
 * another machine, and at boot that copy resumed the turns the copy found cut,
 * calling the AI provider: 13 attempts the first time (refused only because the
 * credentials were missing), 32 connections to the provider the second. A copy
 * is for measuring, and a copy that acts doubles the work of the real primary.
 *
 * With `TOPICS_QUIET=1` the server boots, serves its API and writes its own DB,
 * and starts nothing that reaches outside: no resume of cut turns, no wakes, no
 * dispatcher, no scheduled cards, no channels or notifications, no replica, no
 * lease, no relay or tunnel client, no node calls, no GitHub, no provider calls,
 * no cleanup of folders or refs outside its data dir (worktree GC, scratch and
 * node-check checkouts, delivery and land-carry refs, offload rounds: the paths
 * come from the copied DB and belong to the real primary).
 * Every such start reads `quietSkip(what)` first; an existing switch for one of
 * them keeps working and quiet mode turns it off as well.
 *
 * Unset (the default) changes nothing.
 */

export const QUIET_ENV = "TOPICS_QUIET";

/** True when this process was started with the quiet switch on. Read every time: tests flip it. */
export function isQuietMode(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[QUIET_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

/**
 * `TOPICS_QUIET_KEEP`: comma-separated fragments of a start's name that stay ON
 * in quiet mode. For profiling a copy with the read-only polls alive (CI
 * status, usage sampling) without letting it act: never list a start that
 * writes outside the copy.
 */
export const QUIET_KEEP_ENV = "TOPICS_QUIET_KEEP";

function quietKeeps(what: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[QUIET_KEEP_ENV];
  if (!raw) return false;
  const lower = what.toLowerCase();
  return raw.split(",").some((f) => f.trim() !== "" && lower.includes(f.trim().toLowerCase()));
}

const said = new Set<string>();

/**
 * The one door every external start goes through: true (skip it) in quiet mode,
 * with one log line per kind of start, so the boot log lists what stayed off.
 */
export function quietSkip(what: string): boolean {
  if (!isQuietMode()) return false;
  if (quietKeeps(what)) return false;
  if (!said.has(what)) {
    said.add(what);
    console.log(`[quiet] ${what}: off (${QUIET_ENV}=1)`);
  }
  return true;
}

/** Why the resume of cut turns does not run now, or null when it may run. */
export type ResumeRefusal = "quiet" | "not_primary";

/**
 * Whether the automatic resume of cut turns may call the provider (MACHINE-27).
 * Quiet mode never does. With the primary lease configured, only the primary
 * holding a valid lease does (`isPrimary` is the role's answer, fence and boot
 * wait included). Without the lease nothing changes from before it existed.
 */
export function resumeRefusal(state: { quiet: boolean; leaseConfigured: boolean; isPrimary: () => boolean }): ResumeRefusal | null {
  if (state.quiet) return "quiet";
  if (state.leaseConfigured && !state.isPrimary()) return "not_primary";
  return null;
}
