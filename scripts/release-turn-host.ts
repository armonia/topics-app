/**
 * postinstall: builds the Rust turn host inside a release folder.
 *
 * WHY HERE. The first release that carries the host is built by the
 * `release.sh` already in production, and is launched by a supervisor started
 * from an older release: neither has a step for it. What both do run, from the
 * new tree, is `bun install` (before the folder goes read-only, and again when
 * `release-ensure-deps.sh` restores it). Anywhere else (checkout, worktree,
 * CI) this does nothing.
 *
 * A build that fails never fails the install: the Bun host still serves the
 * turns, and `ensure-turn-host.sh` has already said why in the release log.
 */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const tree = resolve(import.meta.dir, "..");
const releases = process.env.TOPICS_RELEASES_DIR || join(homedir(), ".topics", "releases");

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

if (process.platform !== "win32" && real(dirname(tree)) === real(releases)) {
  // One cargo target dir for every release, so the dependencies compile once.
  spawnSync("/bin/bash", [join(tree, "scripts", "ensure-turn-host.sh"), tree], {
    stdio: "inherit",
    env: { ...process.env, TOPICS_TURN_HOST_TARGET_DIR: join(releases, ".turn-host-target") },
  });
}
