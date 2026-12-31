/**
 * Standing cleanup of the attachments folder (`media/`): what is useless goes to
 * the Trash on its own, never deleted for good, and the person sees the list
 * before it leaves.
 *
 * The rule is generic: no path or folder name is wired in. It is OFF by default
 * (a fresh install keeps every file) and the person turns it on in Settings.
 *
 * What counts as useless, in order of precedence:
 *   - `junk-folder`: a `.git` or `node_modules` folder inside the attachments;
 *   - `duplicate`: a second copy with the same content hash;
 *   - `test-video`: a video older than `videoDays`;
 *   - `old-proof`: a screenshot or clip older than `proofDays`.
 *
 * What always stays (checked before any of the above):
 *   - files a person uploaded (the uploads folder, files named by a user message);
 *   - files named by a pinned message or by a card that is still open;
 *   - anything that is not an image or a video (decks, documents, archives:
 *     the final deliveries).
 *
 * The planner is pure: it receives the inventory and the keep-sets and returns
 * a verdict per entry. Reading the disk and the database is the caller's job.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { dirname, extname, join, resolve, sep } from "node:path";
import { DEFAULT_MEDIA_CLEANUP } from "../../shared/setting-defaults";

export interface CleanupRule {
  enabled: boolean;
  /** Screenshots and clips older than this many days are useless. */
  proofDays: number;
  /** Videos older than this many days are useless (test recordings pile up fast). */
  videoDays: number;
  dedupe: boolean;
  junkFolders: boolean;
}

export const DEFAULT_CLEANUP_RULE: CleanupRule = { ...DEFAULT_MEDIA_CLEANUP, dedupe: true, junkFolders: true };

export type CleanupReason = "junk-folder" | "duplicate" | "test-video" | "old-proof";

export interface InventoryEntry {
  path: string;
  size: number;
  mtimeMs: number;
  /** A whole folder (only `.git` / `node_modules`), judged as one unit. */
  isDir?: boolean;
}

export interface KeepContext {
  /** Absolute paths a person uploaded or named in their own messages. */
  personPaths: ReadonlySet<string>;
  /** Absolute paths named by pinned messages or by cards still open. */
  livePaths: ReadonlySet<string>;
  /** Folders whose whole content is a person's upload. */
  uploadDirs: readonly string[];
  /** Folders of active projects: anything inside stays. */
  liveDirs?: readonly string[];
}

export interface CleanupVerdict {
  path: string;
  size: number;
  reason: CleanupReason;
  isDir?: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const VIDEO_EXT = new Set([".webm", ".mp4", ".mov"]);
const JUNK_NAMES = new Set([".git", "node_modules"]);

const isInside = (p: string, dir: string): boolean => p === dir || p.startsWith(dir.endsWith(sep) ? dir : dir + sep);

function isProtected(path: string, ctx: KeepContext): boolean {
  if (ctx.personPaths.has(path) || ctx.livePaths.has(path)) return true;
  if (ctx.liveDirs?.some((d) => isInside(path, d))) return true;
  return ctx.uploadDirs.some((d) => isInside(path, d));
}

/** A folder is protected when any protected path sits inside it. */
function folderHoldsProtected(dir: string, ctx: KeepContext): boolean {
  for (const set of [ctx.personPaths, ctx.livePaths]) for (const p of set) if (isInside(p, dir)) return true;
  if (ctx.liveDirs?.some((d) => isInside(d, dir))) return true;
  return ctx.uploadDirs.some((d) => isInside(d, dir) || isInside(dir, d));
}

/**
 * Which entries leave, and why. `hashOf` is only called on files that already
 * look useless-or-duplicate candidates of the same size, so hashing stays cheap.
 */
export async function planCleanup(
  entries: readonly InventoryEntry[],
  ctx: KeepContext,
  rule: CleanupRule,
  now: number,
  hashOf: (path: string) => Promise<string | null> = async () => null,
): Promise<CleanupVerdict[]> {
  if (!rule.enabled) return [];
  const out: CleanupVerdict[] = [];
  const taken = new Set<string>();
  const take = (e: InventoryEntry, reason: CleanupReason) => {
    taken.add(e.path);
    out.push({ path: e.path, size: e.size, reason, ...(e.isDir ? { isDir: true } : {}) });
  };

  if (rule.junkFolders) {
    for (const e of entries) if (e.isDir && !folderHoldsProtected(e.path, ctx)) take(e, "junk-folder");
  }

  const files = entries.filter((e) => !e.isDir && !taken.has(e.path) && !out.some((v) => v.isDir && isInside(e.path, v.path)));
  const evidence = files.filter((e) => {
    const ext = extname(e.path).toLowerCase();
    return IMAGE_EXT.has(ext) || VIDEO_EXT.has(ext);
  });

  const keepers = new Set<string>();
  if (rule.dedupe) {
    const bySize = new Map<number, InventoryEntry[]>();
    for (const e of evidence) if (e.size > 0) bySize.set(e.size, [...(bySize.get(e.size) ?? []), e]);
    for (const group of bySize.values()) {
      if (group.length < 2) continue;
      const byHash = new Map<string, InventoryEntry[]>();
      for (const e of group) {
        const h = await hashOf(e.path);
        if (h) byHash.set(h, [...(byHash.get(h) ?? []), e]);
      }
      for (const copies of byHash.values()) {
        if (copies.length < 2) continue;
        // Keep a protected copy if there is one, else the oldest: the original.
        const keep = copies.find((c) => isProtected(c.path, ctx)) ?? [...copies].sort((a, b) => a.mtimeMs - b.mtimeMs)[0]!;
        // The kept copy is exempt from the age pass: otherwise an old original and a recent copy would both leave.
        keepers.add(keep.path);
        for (const c of copies) if (c !== keep && !isProtected(c.path, ctx)) take(c, "duplicate");
      }
    }
  }

  for (const e of evidence) {
    if (taken.has(e.path) || keepers.has(e.path) || isProtected(e.path, ctx)) continue;
    const age = now - e.mtimeMs;
    if (VIDEO_EXT.has(extname(e.path).toLowerCase()) && age > rule.videoDays * DAY_MS) take(e, "test-video");
    else if (age > rule.proofDays * DAY_MS) take(e, "old-proof");
  }
  return out;
}

/** Hands the thread back to the event loop so a long walk never freezes the server. */
const yieldToLoop = (): Promise<void> => new Promise((r) => setImmediate(r));

/** Lists the attachments folder. `.git` and `node_modules` are reported as one entry and never entered. */
export async function inventoryMedia(root: string): Promise<InventoryEntry[]> {
  const out: InventoryEntry[] = [];
  let seen = 0;
  const walk = async (dir: string): Promise<void> => {
    let names: string[];
    try { names = await readdir(dir); } catch { return; }
    for (const name of names) {
      if (++seen % 200 === 0) await yieldToLoop();
      const full = join(dir, name);
      let st;
      try { st = await lstat(full); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (JUNK_NAMES.has(name)) out.push({ path: full, size: await folderSize(full), mtimeMs: st.mtimeMs, isDir: true });
        else await walk(full);
      } else if (st.isFile()) out.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
    }
  };
  await walk(resolve(root));
  return out;
}

async function folderSize(dir: string): Promise<number> {
  let total = 0;
  let names: string[];
  try { names = await readdir(dir); } catch { return 0; }
  let n = 0;
  for (const name of names) {
    if (++n % 200 === 0) await yieldToLoop();
    try {
      const st = await lstat(join(dir, name));
      if (st.isDirectory() && !st.isSymbolicLink()) total += await folderSize(join(dir, name));
      else if (st.isFile()) total += st.size;
    } catch { /* vanished while counting */ }
  }
  return total;
}

export async function sha1OfFile(path: string): Promise<string | null> {
  try {
    const fh = await open(path, "r");
    try {
      const h = createHash("sha1");
      const block = Buffer.allocUnsafe(1 << 20);
      for (;;) {
        const { bytesRead } = await fh.read(block, 0, block.length, null);
        if (bytesRead <= 0) break;
        h.update(block.subarray(0, bytesRead));
      }
      return h.digest("hex");
    } finally { await fh.close(); }
  } catch { return null; }
}

/** What the cleanup remembers: which files left and when, so a chat can say so instead of showing a broken image. */
export interface CleanupLog {
  removed: Record<string, string>;
  runs: { at: string; count: number; freedBytes: number }[];
}

export function readCleanupLog(file: string): CleanupLog {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<CleanupLog>;
    return { removed: raw.removed ?? {}, runs: raw.runs ?? [] };
  } catch { return { removed: {}, runs: [] }; }
}

function writeCleanupLog(file: string, log: CleanupLog): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(log));
}

export interface CleanupReport {
  count: number;
  freedBytes: number;
  failed: number;
  at: string;
}

/** Moves every verdict to the Trash through `trash` (never a hard delete) and records it. A failure keeps the file and goes on. */
export async function applyCleanup(
  verdicts: readonly CleanupVerdict[],
  root: string,
  logFile: string,
  trash: (path: string) => Promise<{ ok: boolean }>,
  now: number = Date.now(),
): Promise<CleanupReport> {
  const base = resolve(root);
  const log = readCleanupLog(logFile);
  const at = new Date(now).toISOString();
  let count = 0;
  let freedBytes = 0;
  let failed = 0;
  for (const v of verdicts) {
    const path = resolve(v.path);
    if (!isInside(path, base) || path === base || !existsSync(path)) { failed++; continue; }
    const res = await trash(path).catch(() => ({ ok: false }));
    if (!res.ok) { failed++; continue; }
    log.removed[path] = at;
    count++;
    freedBytes += v.size;
  }
  log.runs = [...log.runs, { at, count, freedBytes }].slice(-100);
  writeCleanupLog(logFile, log);
  return { count, freedBytes, failed, at };
}
