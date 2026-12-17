/**
 * The single check run before the GC removes a foreign worktree or frees the
 * folder of a review card: `git worktree remove` (and `--force`) silently
 * deletes ignored files, and some of them are the only copy (`.env*`,
 * `.claude/settings.local.json`, `.claude-task-summary.md`, test databases).
 *
 * Kept in sync with the `wt-concluse` script of the maintainer tools (`REGEN`,
 * `ignored_own`): same regenerable list, same "identical copy in the main
 * checkout does not count" rule, same precious names (`PRECIOUS`). Change one, change the other.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { runBounded } from "./bounded-spawn";

/** Ignored paths that rebuild themselves: losing them costs time, never work. */
export const DISPOSABLE_IGNORED =
  /(^|\/)(node_modules|\.next|\.turbo|target|dist|build|out|coverage|test-results|playwright-report|\.venv|venv|__pycache__|\.pytest_cache|\.cache|\.parcel-cache|\.svelte-kit|\.astro|\.vercel|\.wrangler|\.open-next|generated\/prisma|dist-[^/]+)(\/|$)|test-results\.json$|\.DS_Store$|\.tsbuildinfo$|\.log$|\.pyc$/;

/**
 * Precious names: always the worktree's own work, even inside a regenerable
 * folder (`build/.env`, `dist/.env.local`, `.cache/x.sqlite`). `git status`
 * reports `!! build/` as a whole folder, so without this check a `.env` inside
 * `build/` would go with it. Same list as `PRECIOUS` in wt-concluse.
 */
export const PRECIOUS_GLOBS = [
  ".env*", "*.local.json", "*.sqlite*", "*.db", "*.pem", "*.key", ".claude-task-summary.md", ".claude/settings.local.json",
] as const;

/** Pathspecs for `git ls-files`: every precious name at any depth. */
export const PRECIOUS_PATHSPECS = PRECIOUS_GLOBS.map((g) => `:(glob)**/${g}`);

const PRECIOUS_NAME = /(^|\/)(\.env[^/]*|[^/]*\.local\.json|[^/]*\.sqlite[^/]*|[^/]*\.db|[^/]*\.pem|[^/]*\.key|\.claude-task-summary\.md)$/;

/** True when `path` has a precious name: it counts even under a regenerable folder. */
export function isPrecious(path: string): boolean {
  return PRECIOUS_NAME.test(path);
}

/** Parses `git status --porcelain --ignored=matching` into the ignored paths, trailing slash dropped. */
export function ignoredPaths(porcelain: string): string[] {
  return porcelain.split("\n").filter((l) => l.startsWith("!! ")).map((l) => l.slice(3).replace(/\/$/, ""));
}

function sameFile(a: string, b: string): boolean {
  try {
    if (!statSync(a).isFile() || !existsSync(b) || !statSync(b).isFile()) return false;
    return readFileSync(a).equals(readFileSync(b));
  } catch { return false; }
}

/** First ignored path in `paths` that is the worktree's own (not regenerable, not a byte copy from `mainPath`), or null. */
export function firstOwnIgnored(paths: readonly string[], worktreePath: string, mainPath: string | null): string | null {
  for (const p of paths) {
    if (DISPOSABLE_IGNORED.test(p) && !isPrecious(p)) continue;
    if (mainPath && sameFile(join(worktreePath, p), join(mainPath, p))) continue;
    return p;
  }
  return null;
}

export type OwnIgnoredResult = { ok: true; path: string | null } | { ok: false };

/**
 * The worktree's own ignored file, if any. `ok: false` when git did not answer:
 * the caller must then keep the folder (unreadable is never "nothing inside").
 */
export async function findOwnIgnoredFile(worktreePath: string, mainPath: string | null): Promise<OwnIgnoredResult> {
  const r = await runBounded(["git", "--no-optional-locks", "-C", worktreePath, "status", "--porcelain", "--ignored=matching"], { stderr: "pipe", timeoutMs: 30_000 });
  if (r.exitCode !== 0) return { ok: false };
  const own = firstOwnIgnored(ignoredPaths(r.stdout), worktreePath, mainPath);
  if (own) return { ok: true, path: own };
  // Second question, on precious names only: it enters the folders status sums up as `!! build/`.
  // Fail-closed: an error or the deadline keeps the folder.
  const p = await runBounded(
    ["git", "-C", worktreePath, "ls-files", "-o", "-i", "--exclude-standard", "-z", "--", ...PRECIOUS_PATHSPECS],
    { stderr: "pipe", timeoutMs: 30_000 },
  );
  if (p.exitCode !== 0) return { ok: false };
  const precious = p.stdout.split("\0").filter(Boolean);
  for (const f of precious) {
    if (mainPath && sameFile(join(worktreePath, f), join(mainPath, f))) continue;
    return { ok: true, path: f };
  }
  return { ok: true, path: null };
}

/** The reason the GC plan shows when a folder stays for this check. */
export function ownIgnoredReason(r: OwnIgnoredResult): string | null {
  if (!r.ok) return "file ignorati illeggibili: git non ha risposto";
  return r.path ? `file ignorato suo: ${r.path}` : null;
}

/** `findOwnIgnoredFile` turned into the GC's keep reason, or null when the folder may go. */
export async function ownIgnoredAt(worktreePath: string, mainPath: string | null): Promise<string | null> {
  return ownIgnoredReason(await findOwnIgnoredFile(worktreePath, mainPath));
}
