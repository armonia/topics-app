/**
 * THE RELEASE AFTER A LAND: from a commit on main to a production server that runs it.
 *
 * Chain, in order:
 *  1. fast-forward the production checkout (a folder named in settings) to the landed commit;
 *  2. read what changed since the commit the server booted on: server code asks for a restart,
 *     client code asks for a new bundle;
 *  3. build the client from a CLEAN worktree of that commit into a staging folder (never from
 *     the live checkout, whose files may be half-edited);
 *  4. server changed: leave a marker, wait for a window without turns (capped), ask for the
 *     restart. The bundle is published by the NEW process at boot (`finishPendingRelease`), once
 *     it reports the landed commit, so the old server never serves a bundle built for the new one.
 *     Only the client changed: publish at once, no restart.
 *
 * Everything the chain touches comes in through `ReleaseDeps`, so the order and the refusals are
 * proved without a git repository, a build or a process to kill.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { touchesServer } from "./auto-land";

/** The longest the release waits for a window without turns before it gives the restart up to the next land. */
export const RELEASE_WINDOW_CAP_MS = 45 * 60_000;
/** How often the window is looked at while it waits. */
export const RELEASE_WINDOW_POLL_MS = 10_000;

export interface RunResult { code: number; stdout: string; stderr?: string }

/** What the window needs to know about the server's turns. */
export interface WindowReading {
  /** Anything computing right now. */
  working: boolean;
  /** Turns that would not come back after a restart. */
  unrecoverable: number;
  /** The restart loses no turn (turns run detached under the broker). */
  lossless: boolean;
}

export interface ReleaseDeps {
  run(argv: string[], cwd: string, capMs?: number): Promise<RunResult>;
  /** The commit this server process booted on, or `null` when unknown (then everything is released). */
  bootCommit: string | null;
  reading(): Promise<WindowReading>;
  /** Asks for the graceful restart: this process ends shortly after. */
  requestRestart(): void;
  sleep(ms: number): Promise<void>;
  now(): number;
  log(line: string): void;
  /** Where the marker and the staging folders live. */
  workDir: string;
  /** Makes node_modules available inside a clean worktree. */
  linkModules(checkout: string, worktree: string): void;
  windowCapMs?: number;
  pollMs?: number;
}

export type ProductionReleaseOutcome =
  | { status: "disabled" }
  | { status: "checkout-refused"; reason: string }
  | { status: "nothing-to-release" }
  | { status: "build-failed"; reason: string }
  | { status: "published-client" }
  | { status: "restart-requested"; waitedMs: number }
  | { status: "window-cap"; waitedMs: number };

export interface PendingRelease { commit: string; staging: string | null; checkout: string }

const markerFile = (workDir: string): string => join(workDir, "pending-release.json");

export function readPendingRelease(workDir: string): PendingRelease | null {
  try {
    const raw = JSON.parse(readFileSync(markerFile(workDir), "utf8")) as Partial<PendingRelease>;
    if (typeof raw.commit !== "string" || typeof raw.checkout !== "string") return null;
    return { commit: raw.commit, checkout: raw.checkout, staging: typeof raw.staging === "string" ? raw.staging : null };
  } catch {
    return null;
  }
}

function writePending(workDir: string, p: PendingRelease): void {
  mkdirSync(workDir, { recursive: true });
  writeFileSync(markerFile(workDir), JSON.stringify(p));
}

function clearPending(workDir: string): void {
  rmSync(markerFile(workDir), { force: true });
}

const clientChanged = (files: readonly string[]): boolean =>
  files.some((f) => f.startsWith("client/") || f.startsWith("shared/") || f === "package.json" || f === "bun.lock");

/** Is the window open: nobody working, or (lossless restart) nobody who would not come back. */
export function windowIsOpen(r: WindowReading): boolean {
  return r.lossless ? r.unrecoverable === 0 : !r.working;
}

/** Builds the client of `commit` in a clean worktree into `staging`. `null` = built; a string = why not. */
async function buildClean(deps: ReleaseDeps, checkout: string, commit: string, staging: string): Promise<string | null> {
  const tree = join(deps.workDir, `release-tree-${commit.slice(0, 12)}`);
  rmSync(tree, { recursive: true, force: true });
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(dirname(staging), { recursive: true });
  const add = await deps.run(["git", "worktree", "add", "--detach", tree, commit], checkout, 120_000);
  if (add.code !== 0) return `worktree add failed: ${(add.stderr ?? add.stdout).trim().slice(0, 200)}`;
  try {
    deps.linkModules(checkout, tree);
    const build = await deps.run(["bun", "run", "scripts/build-client.ts", "--out", staging], tree, 15 * 60_000);
    if (build.code !== 0) return `client build failed (exit ${build.code}): ${(build.stderr ?? build.stdout).trim().slice(-300)}`;
    return existsSync(join(staging, "index.html")) ? null : "client build left no index.html";
  } finally {
    await deps.run(["git", "worktree", "remove", "--force", tree], checkout, 60_000);
    rmSync(tree, { recursive: true, force: true });
  }
}

export interface ReleaseInput {
  /** The settings' production checkout; empty = the release is off. */
  checkout: string | null;
  /** The landed commit (the tip of main). */
  commit: string;
  /** Puts a built bundle in place (`publishBundle`); returns what is wrong with the result, or `null`. */
  publish(staging: string, publicDir: string): { broken: string | null };
}

export async function releaseToProduction(input: ReleaseInput, deps: ReleaseDeps): Promise<ProductionReleaseOutcome> {
  const checkout = input.checkout?.trim();
  if (!checkout) return { status: "disabled" };
  const { commit } = input;

  const head = await deps.run(["git", "rev-parse", "HEAD"], checkout);
  if (head.code !== 0) return { status: "checkout-refused", reason: "the production checkout is not a git checkout" };
  const contains = await deps.run(["git", "merge-base", "--is-ancestor", commit, "HEAD"], checkout);
  if (contains.code !== 0) {
    const ff = await deps.run(["git", "merge", "--ff-only", commit], checkout, 120_000);
    if (ff.code !== 0) return { status: "checkout-refused", reason: `the checkout cannot fast-forward to ${commit.slice(0, 8)}: ${(ff.stderr ?? ff.stdout).trim().slice(0, 200)}` };
  }

  // What the RUNNING server lacks, not what the checkout just gained: a release that gave up its
  // restart (window cap) is still owed by the next land, and the diff from the boot commit says so.
  let files: string[] | null = null;
  if (deps.bootCommit) {
    const diff = await deps.run(["git", "diff", "--name-only", `${deps.bootCommit}..${commit}`], checkout);
    if (diff.code === 0) files = diff.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  }
  const server = touchesServer(files);
  const client = files === null ? true : clientChanged(files);
  if (!server && !client) return { status: "nothing-to-release" };

  let staging: string | null = null;
  if (client) {
    staging = join(deps.workDir, `release-staging-${commit.slice(0, 12)}`);
    const why = await buildClean(deps, checkout, commit, staging);
    if (why) { clearPending(deps.workDir); return { status: "build-failed", reason: why }; }
  }

  if (!server) {
    const done = input.publish(staging as string, join(checkout, "public"));
    rmSync(staging as string, { recursive: true, force: true });
    if (done.broken) return { status: "build-failed", reason: `the published bundle is incomplete: ${done.broken}` };
    deps.log(`[release] client published for ${commit.slice(0, 8)}, no restart needed`);
    return { status: "published-client" };
  }

  writePending(deps.workDir, { commit, staging, checkout });
  const startedAt = deps.now();
  const cap = deps.windowCapMs ?? RELEASE_WINDOW_CAP_MS;
  const poll = deps.pollMs ?? RELEASE_WINDOW_POLL_MS;
  for (;;) {
    if (windowIsOpen(await deps.reading())) break;
    if (deps.now() - startedAt >= cap) {
      clearPending(deps.workDir);
      if (staging) rmSync(staging, { recursive: true, force: true });
      deps.log(`[release] ${commit.slice(0, 8)}: no window without turns in ${Math.round(cap / 60_000)} min, restart left to the next land`);
      return { status: "window-cap", waitedMs: deps.now() - startedAt };
    }
    await deps.sleep(poll);
  }
  deps.log(`[release] ${commit.slice(0, 8)}: window open, restarting`);
  deps.requestRestart();
  return { status: "restart-requested", waitedMs: deps.now() - startedAt };
}

export type FinishOutcome =
  | { status: "none" }
  | { status: "stale"; marked: string }
  | { status: "verified"; commit: string; published: boolean }
  | { status: "broken"; reason: string };

/**
 * Run once at boot. The marker says which commit the restart was for: if this process booted on
 * it, the server half is verified (the process reports the landed commit) and the staged bundle
 * goes in. A marker for another commit is stale (a later land superseded it) and is dropped.
 */
export function finishPendingRelease(
  deps: { workDir: string; bootCommit: string | null; log(line: string): void },
  publish: (staging: string, publicDir: string) => { broken: string | null },
): FinishOutcome {
  const pending = readPendingRelease(deps.workDir);
  if (!pending) return { status: "none" };
  const cleanup = (): void => {
    clearPending(deps.workDir);
    if (pending.staging) rmSync(pending.staging, { recursive: true, force: true });
  };
  if (!deps.bootCommit || deps.bootCommit !== pending.commit) {
    cleanup();
    return { status: "stale", marked: pending.commit };
  }
  let published = false;
  if (pending.staging && existsSync(join(pending.staging, "index.html"))) {
    const done = publish(pending.staging, join(pending.checkout, "public"));
    if (done.broken) {
      cleanup();
      deps.log(`[release] ${pending.commit.slice(0, 8)}: server is on the new commit but the bundle is incomplete: ${done.broken}`);
      return { status: "broken", reason: done.broken };
    }
    published = true;
  }
  cleanup();
  deps.log(`[release] ${pending.commit.slice(0, 8)}: server booted on the landed commit${published ? ", client published" : ""}`);
  return { status: "verified", commit: pending.commit, published };
}
