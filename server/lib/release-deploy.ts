import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";

/**
 * Release mode: the server runs from an immutable release folder
 * (`~/.topics/releases/current`, scripts/release.sh) and the old production
 * checkout is only the git source plus the state root. start-prod.sh says so
 * with two variables: TOPICS_RELEASE_CMD (the running release's own
 * release.sh) and TOPICS_LIVE_CHECKOUT (the checkout a land merges into).
 *
 * A land on that checkout used to go live by itself: the watcher restarted the
 * server on the new sources and the land rebuilt `public/`. In release mode
 * neither happens (nothing runs from the checkout any more), so the land asks
 * for a release of the checkout's main instead: build, gate, smoke, atomic
 * switch, restart. Detached, because the restart ends this very process.
 */
export function releaseDeployArgv(repoPath: string, env: NodeJS.ProcessEnv = process.env): string[] | null {
  const cmd = env.TOPICS_RELEASE_CMD;
  const live = env.TOPICS_LIVE_CHECKOUT;
  if (!cmd || !live) return null;
  try {
    if (realpathSync(repoPath) !== realpathSync(live)) return null;
  } catch {
    return null;
  }
  return ["bash", cmd, "deploy", "main"];
}

/** Starts the release of the live checkout's main; false when not in release mode for this repo. */
export function startReleaseDeploy(repoPath: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const argv = releaseDeployArgv(repoPath, env);
  if (!argv) return false;
  const child = spawn(argv[0], argv.slice(1), {
    detached: true,
    stdio: "ignore",
    env: { ...env, TOPICS_RELEASE_REPO: env.TOPICS_LIVE_CHECKOUT },
  });
  child.unref();
  return true;
}
