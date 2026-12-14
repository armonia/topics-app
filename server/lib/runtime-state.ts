/**
 * Where the server keeps the small files that are runtime state and not
 * configuration: freeze ledger, memory samples, node breakers, saving holds,
 * cloud runs, direct endpoints, push keys.
 *
 * They used to sit loose in the state root, which in dev and under the
 * production LaunchAgent IS the checkout: an untracked file there held every
 * land shut (mem-samples.json, 17/09). They now live in one folder, `.state/`
 * (already ignored by git), and `migrateRootStateFiles` moves the old ones at boot.
 */
import { copyFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";

export const RUNTIME_STATE_FOLDER = ".state";

/** The files that used to live in the state root, by name. */
export const ROOT_STATE_FILES = [
  "swap-freeze.json",
  "node-breakers.json",
  "mem-samples.json",
  "saving-holds.json",
  "claude-cloud-runs.json",
  "direct-endpoints.json",
  "vapid-keys.json",
] as const;

/**
 * Files a rolled-back release must still find where it looked: copied, not moved.
 * The push keys sign every subscription; the direct endpoints are the owner's own
 * configuration, which a rollback would otherwise silently drop to an empty list.
 * The rest is runtime bookkeeping a rollback rebuilds on its own.
 */
const COPIED_FILES: ReadonlySet<string> = new Set(["vapid-keys.json", "direct-endpoints.json"]);

export function runtimeStatePath(stateDir: string, name: string): string {
  return join(stateDir, RUNTIME_STATE_FOLDER, name);
}

/**
 * Moves every old root file under `.state/`. A file already there wins (the
 * new place is the live one) and the old one is left alone. The push keys are
 * copied, never moved (and so are the direct endpoints): a subscription is
 * bound to its key, and a release reverted to the old layout must sign with
 * the same one.
 */
export function migrateRootStateFiles(stateDir: string, log: (line: string) => void = console.log): string[] {
  const moved: string[] = [];
  for (const name of ROOT_STATE_FILES) {
    const from = join(stateDir, name);
    const to = runtimeStatePath(stateDir, name);
    if (!existsSync(from) || existsSync(to)) continue;
    try {
      mkdirSync(join(stateDir, RUNTIME_STATE_FOLDER), { recursive: true });
      if (COPIED_FILES.has(name)) copyFileSync(from, to);
      else renameSync(from, to);
      moved.push(name);
    } catch (err) {
      log(`[state] could not move ${name} to ${RUNTIME_STATE_FOLDER}/: ${(err as Error).message}`);
    }
  }
  if (moved.length) log(`[state] moved to ${RUNTIME_STATE_FOLDER}/: ${moved.join(", ")}`);
  return moved;
}
