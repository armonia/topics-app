import { spawn } from "node:child_process";
import { readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { SPAWN_TIMEOUT } from "../../scripts/lib/git/bounded-spawn";
import { runGit } from "../../scripts/lib/git/run-git";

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
export function releaseDeployArgv(repoPath: string, env: NodeJS.ProcessEnv = process.env, rev = "main"): string[] | null {
  const cmd = env.TOPICS_RELEASE_CMD;
  const live = env.TOPICS_LIVE_CHECKOUT;
  if (!cmd || !live) return null;
  try {
    if (realpathSync(repoPath) !== realpathSync(live)) return null;
  } catch {
    return null;
  }
  return ["bash", cmd, "deploy", rev];
}

/** Starts `release.sh deploy <rev>` of the live checkout; false when not in release mode for this repo. */
export function startReleaseDeploy(repoPath: string, env: NodeJS.ProcessEnv = process.env, rev = "main"): boolean {
  const argv = releaseDeployArgv(repoPath, env, rev);
  if (!argv) return false;
  const child = spawn(argv[0], argv.slice(1), {
    detached: true,
    stdio: "ignore",
    env: { ...env, TOPICS_RELEASE_REPO: env.TOPICS_LIVE_CHECKOUT },
  });
  child.unref();
  return true;
}

type Git = (cwd: string, args: string[]) => Promise<{ code: number; stdout: string }>;

export interface MainReleaseDeps {
  env?: NodeJS.ProcessEnv;
  git?: Git;
  /** Spawns the deploy; default `startReleaseDeploy`. */
  deploy?: (repoPath: string, env: NodeJS.ProcessEnv, rev: string) => boolean;
}

/** started = a deploy was spawned; already = main is already released or in flight; off = not in release mode. */
export type MainRelease = "started" | "already" | "off";

const realGit: Git = (cwd, args) =>
  runGit(cwd, args, { timeoutMs: args[0] === "fetch" ? SPAWN_TIMEOUT.write : SPAWN_TIMEOUT.query, env: { GIT_TERMINAL_PROMPT: "0" } });

/** Last sha a deploy was asked for, per live checkout. In memory: after a restart `current` answers. */
const asked = new Map<string, string>();
/** One request at a time: the dedup reads then writes `asked`. */
let chain: Promise<unknown> = Promise.resolve();

/** @internal Test seam: forget what this process asked. */
export function resetMainReleaseMemory(): void {
  asked.clear();
}

async function fullSha(git: Git, cwd: string, rev: string): Promise<string | null> {
  const r = await git(cwd, ["rev-parse", "--verify", "-q", `${rev}^{commit}`]).catch(() => null);
  const sha = r && r.code === 0 ? r.stdout.trim() : "";
  return sha || null;
}

async function isAncestor(git: Git, cwd: string, a: string, b: string): Promise<boolean> {
  if (a === b) return true;
  const r = await git(cwd, ["merge-base", "--is-ancestor", a, b]).catch(() => null);
  return r?.code === 0;
}

/**
 * The newest main the live checkout can see. A land through GitHub's merge queue
 * never merges locally: the merge exists on origin first, and the local main
 * catches up minutes later. So origin is fetched and wins when it is ahead; a
 * local main ahead of origin (lands not pushed yet) wins otherwise.
 */
async function newestMain(git: Git, cwd: string): Promise<string | null> {
  await git(cwd, ["fetch", "-q", "origin", "main"]).catch(() => null);
  const local = await fullSha(git, cwd, "refs/heads/main");
  const remote = await fullSha(git, cwd, "refs/remotes/origin/main");
  if (local && remote) return (await isAncestor(git, cwd, local, remote)) ? remote : local;
  return remote ?? local;
}

function currentRelease(env: NodeJS.ProcessEnv): string | null {
  const dir = env.TOPICS_RELEASES_DIR || join(homedir(), ".topics", "releases");
  try {
    return basename(readlinkSync(join(dir, "current")));
  } catch {
    return null;
  }
}

/**
 * Asks for ONE release of the live checkout's main after a land, whichever way
 * the land reached main (a local merge, or a pull request GitHub's merge queue
 * merged). `commit` is the landed main commit when the caller has it; `null`
 * means "the newest main", read from origin. Several lands that reach main
 * together ask for the same commit (or one contained in a newer request) and
 * get `already`: one release, on the newest main, not one per card.
 */
export function requestMainRelease(repoPath: string, commit: string | null, deps: MainReleaseDeps = {}): Promise<MainRelease> {
  const run = chain.then(() => askOnce(repoPath, commit, deps));
  chain = run.catch(() => undefined);
  return run;
}

async function askOnce(repoPath: string, commit: string | null, deps: MainReleaseDeps): Promise<MainRelease> {
  const env = deps.env ?? process.env;
  if (!releaseDeployArgv(repoPath, env)) return "off";
  const git = deps.git ?? realGit;
  const deploy = deps.deploy ?? startReleaseDeploy;
  const target = commit ? await fullSha(git, repoPath, commit) : await newestMain(git, repoPath);
  // Nothing readable: fall back to the plain `deploy main` of before, without dedup.
  if (!target) return deploy(repoPath, env, "main") ? "started" : "off";
  for (const done of [currentRelease(env), asked.get(repoPath) ?? null]) {
    if (done && (await isAncestor(git, repoPath, target, done))) return "already";
  }
  if (!deploy(repoPath, env, target)) return "off";
  asked.set(repoPath, target);
  return "started";
}
