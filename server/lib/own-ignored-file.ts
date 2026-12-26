/**
 * The single check run before any pass of the GC removes a folder, whatever the
 * card says and also with no card: `git worktree remove` (and `--force`) silently
 * deletes ignored files, and some of them are the only copy (`.env*`,
 * `.claude/settings.local.json`, `.claude-task-summary.md`, test databases).
 *
 * Kept in sync with the `wt-concluse` script of the maintainer tools (`REGEN`,
 * `ignored_own`): same regenerable list, same "identical copy in the main
 * checkout does not count" rule, same precious names (`PRECIOUS`). Change one, change the other.
 * One difference on purpose: `wt-concluse` lists the Tauri sidecars as regenerable, here they
 * must be a copy of the main checkout's (WORKTREE-19).
 */
import { existsSync } from "node:fs";
import { lstat, open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { worktreeHasNoGit, worktreeRegistrationLost } from "../services/worktree-registration";
import { runBounded } from "./bounded-spawn";

/**
 * Ignored paths that rebuild themselves: losing them costs time, never work.
 * The ones this repo names, each with the command that writes it:
 *   openspec/coverage-map.json  `bun run lint:openspec` (check-spec-coverage.ts --json)
 *   .build-client/              `bun run build:client` (staging of build-client.ts)
 *   reports/mutation/           `bun run mutation` (stryker.config.mjs)
 *   design-conformity.json      `bun run lint:design-system` (spec-flow)
 */
export const DISPOSABLE_IGNORED =
  /(^|\/)(node_modules|\.next|\.turbo|target|dist|build|out|coverage|test-results|playwright-report|\.venv|venv|__pycache__|\.pytest_cache|\.cache|\.parcel-cache|\.svelte-kit|\.astro|\.vercel|\.wrangler|\.open-next|generated\/prisma|dist-[^/]+|\.build-client|reports\/mutation)(\/|$)|(^|\/)openspec\/coverage-map\.json$|(^|\/)design-conformity\.json$|test-results\.json$|\.DS_Store$|\.tsbuildinfo$|\.log$|\.pyc$/;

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

/** Ceilings for comparing an ignored folder with its copy in the main checkout: past them the folder stays. */
export const FOLDER_COMPARE_MAX_FILES = 500;
/** Sum of the sizes of the files compared (each is read twice, once per side). 512 MiB covers the Tauri sidecars (~254 MB). */
export const FOLDER_COMPARE_MAX_BYTES = 512 * 1024 * 1024;

const CHUNK = 1024 * 1024;

type Budget = { files: number; bytes: number };

/** Chunked, so a 128 MB sidecar never sits twice in the server's memory; the event loop is free between reads. */
async function sameBytes(a: string, b: string, size: number): Promise<boolean> {
  const fa = await open(a, "r");
  const fb = await open(b, "r").catch(async (e) => { await fa.close(); throw e; });
  try {
    const [ba, bb] = [Buffer.allocUnsafe(CHUNK), Buffer.allocUnsafe(CHUNK)];
    for (let off = 0; off < size; off += CHUNK) {
      const n = Math.min(CHUNK, size - off);
      const [ra, rb] = await Promise.all([fa.read(ba, 0, n, off), fb.read(bb, 0, n, off)]);
      if (ra.bytesRead !== n || rb.bytesRead !== n || !ba.subarray(0, n).equals(bb.subarray(0, n))) return false;
    }
    return true;
  } finally {
    await Promise.all([fa.close(), fb.close()]);
  }
}

/** Size first (a stat each), contents only when the sizes match. Unreadable or over budget = not the same. */
async function sameFile(a: string, b: string, budget: Budget = { files: 1, bytes: FOLDER_COMPARE_MAX_BYTES }): Promise<boolean> {
  try {
    const [sa, sb] = await Promise.all([stat(a), stat(b)]);
    if (!sa.isFile() || !sb.isFile() || sa.size !== sb.size) return false;
    if (budget.files-- <= 0 || (budget.bytes -= sa.size) < 0) return false;
    return await sameBytes(a, b, sa.size);
  } catch { return false; }
}

/** Every regular file under `dir` (relative paths), or null when something else is in there (link, socket) or the file ceiling is hit. */
async function listFiles(dir: string, rel = "", out: string[] = []): Promise<string[] | null> {
  for (const e of await readdir(join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) { if (!(await listFiles(dir, r, out))) return null; }
    else if (e.isFile()) { if (out.push(r) > FOLDER_COMPARE_MAX_FILES) return null; }
    else return null;
  }
  return out;
}

/**
 * The exact files the scripts of this repo write, whole path anchored. Unlike `DISPOSABLE_IGNORED` no
 * folder is trusted by its name: a file that is not listed here counts as somebody's.
 *   .cache/checks/              the tsconfig `tsBuildInfoFile`s and `cachePath` in scripts/lint.ts
 *   src-tauri/binaries/         build-{server,turn-host}-sidecar.sh, build-{pty,webrtc}-bridge.sh
 *   design-conformity.json      `bun run lint:design-system`
 *   openspec/coverage-map.json  `bun run lint:openspec`
 * The sidecars still have to be byte copies to go: `firstOwnIgnored` asks that after this (WORKTREE-19).
 */
const SCRIPT_OUTPUTS: readonly RegExp[] = [
  /^\.cache\/checks\/(client-app|client-node|client-tests|server|e2e|relay)\.tsbuildinfo$/,
  /^\.cache\/checks\/eslint-(client|relay|server)-[0-9a-f]{16}\.cache$/,
  /^desktop-tauri\/src-tauri\/binaries\/(topics-server|turn-host|pty-bridge|webrtc-bridge)-((aarch64|x86_64|universal)-apple-darwin|x86_64-pc-windows-msvc\.exe|x86_64-unknown-linux-gnu)$/,
  /^design-conformity\.json$/,
  /^openspec\/coverage-map\.json$/,
];

/**
 * True when every file in the ignored folder `p` is regenerable by rule or a byte copy of the same
 * path in the main checkout (the Tauri sidecars a worktree gets cloned in). A precious name inside is
 * always the worktree's own, and so is anything we could not read in full: fail-closed.
 * NOTE: this folder rule has no twin in `wt-concluse` yet, which still keeps such a folder.
 */
async function folderIsNotOwn(p: string, worktreePath: string, mainPath: string): Promise<boolean> {
  try {
    if (!(await stat(join(worktreePath, p))).isDirectory()) return false;
    const files = await listFiles(join(worktreePath, p));
    if (!files) return false;
    const budget: Budget = { files: FOLDER_COMPARE_MAX_FILES, bytes: FOLDER_COMPARE_MAX_BYTES };
    for (const f of files) {
      const rel = `${p}/${f}`;
      if (isPrecious(rel)) return false;
      if (DISPOSABLE_IGNORED.test(rel)) continue;
      if (!(await sameFile(join(worktreePath, rel), join(mainPath, rel), budget))) return false;
    }
    return true;
  } catch { return false; }
}

/**
 * The strict question of the `saved` mode: is EVERY file at the ignored path `p` a script output by exact
 * name, or a byte copy of the same path in the main checkout? A precious name, a link (even at `p`
 * itself), an unreadable folder or a ceiling passed answers no: the folder stays.
 */
export async function isRebuiltOrCopied(p: string, worktreePath: string, mainPath: string): Promise<boolean> {
  try {
    const rel = p.replace(/\/$/, "");
    const top = await lstat(join(worktreePath, rel));
    const inside = top.isDirectory() ? await listFiles(join(worktreePath, rel)) : top.isFile() ? [""] : null;
    if (!inside) return false;
    const budget: Budget = { files: FOLDER_COMPARE_MAX_FILES, bytes: FOLDER_COMPARE_MAX_BYTES };
    for (const f of inside) {
      const file = f ? `${rel}/${f}` : rel;
      if (isPrecious(file)) return false;
      if (SCRIPT_OUTPUTS.some((re) => re.test(file))) continue;
      if (!(await sameFile(join(worktreePath, file), join(mainPath, file), budget))) return false;
    }
    return true;
  } catch { return false; }
}

/** First ignored path in `paths` that is the worktree's own (not regenerable, not a byte copy from `mainPath`), or null. */
export async function firstOwnIgnored(paths: readonly string[], worktreePath: string, mainPath: string | null): Promise<string | null> {
  for (const p of paths) {
    if (DISPOSABLE_IGNORED.test(p) && !isPrecious(p)) continue;
    if (mainPath && (await sameFile(join(worktreePath, p), join(mainPath, p)) || await folderIsNotOwn(p, worktreePath, mainPath))) continue;
    return p;
  }
  return null;
}

export type OwnIgnoredResult = { ok: true; path: string | null } | { ok: false };

/**
 * How git is asked about this folder, or null when it cannot be. With the
 * registration lost git exits 128 in there forever, which would keep the folder
 * for good: the main checkout's git dir reads the same tree. With no `.git` at
 * all git would climb to a parent repository and answer about that one.
 */
async function gitFor(worktreePath: string, mainPath: string | null): Promise<string[] | null> {
  if (worktreeHasNoGit(worktreePath)) return null;
  const base = ["git", "--no-optional-locks", "-C", worktreePath];
  if (!worktreeRegistrationLost(worktreePath)) return base;
  if (!mainPath) return null;
  const common = await runBounded(["git", "-C", mainPath, "rev-parse", "--path-format=absolute", "--git-common-dir"], { stderr: "pipe", timeoutMs: 30_000 });
  return common.exitCode === 0 ? [...base, `--git-dir=${common.stdout.trim()}`, `--work-tree=${worktreePath}`] : null;
}

/**
 * The worktree's own ignored file, if any. `ok: false` when git did not answer:
 * the caller must then keep the folder (unreadable is never "nothing inside").
 */
export async function findOwnIgnoredFile(worktreePath: string, mainPath: string | null): Promise<OwnIgnoredResult> {
  const git = await gitFor(worktreePath, mainPath);
  if (!git) return { ok: false };
  const r = await runBounded([...git, "status", "--porcelain", "--ignored=matching"], { stderr: "pipe", timeoutMs: 30_000 });
  if (r.exitCode !== 0) return { ok: false };
  const own = await firstOwnIgnored(ignoredPaths(r.stdout), worktreePath, mainPath);
  if (own) return { ok: true, path: own };
  // Second question, on precious names only: it enters the folders status sums up as `!! build/`.
  // Fail-closed: an error or the deadline keeps the folder.
  const p = await runBounded(
    [...git, "ls-files", "-o", "-i", "--exclude-standard", "-z", "--", ...PRECIOUS_PATHSPECS],
    { stderr: "pipe", timeoutMs: 30_000 },
  );
  if (p.exitCode !== 0) return { ok: false };
  const precious = p.stdout.split("\0").filter(Boolean);
  for (const f of precious) {
    if (mainPath && await sameFile(join(worktreePath, f), join(mainPath, f))) continue;
    return { ok: true, path: f };
  }
  return { ok: true, path: null };
}

const OWN_FILE_REASON = "file ignorato suo: ";

const HIDDEN_FILE_REASON = "file nascosto a git: ";

/** A keep reason that names a file: shown as it is, digits included. */
export const namesOwnFile = (reason: string): boolean => reason.startsWith(OWN_FILE_REASON) || reason.startsWith(HIDDEN_FILE_REASON);

/**
 * A tracked file git was told not to look at (`skip-worktree`, `assume-unchanged`):
 * its changes never show in `git status`, so nothing else would notice them.
 * A sparse checkout marks the files it left out: only one on disk counts.
 */
async function hiddenFileReason(worktreePath: string): Promise<string | null> {
  // Without its registration the folder has no index of its own to ask.
  if (worktreeRegistrationLost(worktreePath)) return null;
  const r = await runBounded(["git", "--no-optional-locks", "-C", worktreePath, "ls-files", "-v", "-z"], { stderr: "pipe", timeoutMs: 30_000 });
  if (r.exitCode !== 0) return "file nascosti a git illeggibili";
  const hidden = r.stdout.split("\0").find((l) => /^[a-zS] /.test(l) && existsSync(join(worktreePath, l.slice(2))));
  return hidden ? HIDDEN_FILE_REASON + hidden.slice(2) : null;
}

/** The reason the GC plan shows when a folder stays for this check. */
export function ownIgnoredReason(r: OwnIgnoredResult): string | null {
  if (!r.ok) return "file ignorati illeggibili: git non ha risposto";
  return r.path ? OWN_FILE_REASON + r.path : null;
}

/** `findOwnIgnoredFile` turned into the GC's keep reason, or null when the folder may go. */
export async function ownIgnoredAt(worktreePath: string, mainPath: string | null): Promise<string | null> {
  return ownIgnoredReason(await findOwnIgnoredFile(worktreePath, mainPath)) ?? await hiddenFileReason(worktreePath);
}
