/**
 * Glue for the standing attachments cleanup: the rule stored in the data folder,
 * the keep-sets read from the database, the preview, the run and the periodic
 * job. The pure decisions live in `lib/media-cleanup.ts`.
 */
import { getPrimaryRole } from "../../scripts/lib/db/primary-role";
import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  DEFAULT_CLEANUP_RULE,
  applyCleanup,
  inventoryMedia,
  planCleanup,
  readCleanupLog,
  sha1OfFile,
  type CleanupReport,
  type CleanupRule,
  type CleanupVerdict,
  type KeepContext,
} from "../lib/media-cleanup";
import { moveToTrash } from "../../scripts/lib/git/trash";

export interface MediaCleanupPaths {
  /** The folder the cleanup judges. */
  mediaDir: string;
  /** The folder of people's uploads, never touched. */
  uploadsDir: string;
  /** Where the rule and the log live. */
  dataDir: string;
}

const ruleFile = (p: MediaCleanupPaths) => join(p.dataDir, "media-cleanup-rule.json");
export const cleanupLogFile = (dataDir: string) => join(dataDir, "media-cleanup-log.json");

export function readCleanupRule(p: MediaCleanupPaths): CleanupRule {
  try {
    return normalizeRule(JSON.parse(readFileSync(ruleFile(p), "utf8")));
  } catch { return { ...DEFAULT_CLEANUP_RULE }; }
}

/** Anything unusable falls back to the default for that field, so a bad write never turns the rule on by accident. */
export function normalizeRule(raw: unknown): CleanupRule {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const days = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) && v >= 1 && v <= 3650 ? Math.floor(v) : d);
  return {
    enabled: r.enabled === true,
    proofDays: days(r.proofDays, DEFAULT_CLEANUP_RULE.proofDays),
    videoDays: days(r.videoDays, DEFAULT_CLEANUP_RULE.videoDays),
    dedupe: r.dedupe !== false,
    junkFolders: r.junkFolders !== false,
  };
}

export function writeCleanupRule(p: MediaCleanupPaths, rule: CleanupRule): void {
  mkdirSync(dirname(ruleFile(p)), { recursive: true });
  writeFileSync(ruleFile(p), JSON.stringify(rule));
}

/** Every absolute path a JSON array column or a `MEDIA:` line names. */
function pathsIn(text: string | null | undefined, into: Set<string>): void {
  if (!text) return;
  if (text.startsWith("[")) {
    try { for (const x of JSON.parse(text)) if (typeof x === "string") into.add(resolve(x)); } catch { /* not JSON */ }
  }
  for (const m of text.matchAll(/MEDIA:\s*(\/[^\s"'`)\]]+)/g)) into.add(resolve(m[1]!));
}

/** What always stays: a person's files, pinned chats, cards still open. */
export function collectKeepContext(db: Database, p: MediaCleanupPaths): KeepContext {
  const person = new Set<string>();
  const live = new Set<string>();
  // No read is swallowed: a failed query must stop the round, because an empty keep-set would make people's files look useless.

  for (const r of (db.query("SELECT content, media FROM messages WHERE role = 'user'").all() as { content: string; media: string | null }[])) {
    pathsIn(r.media, person);
    pathsIn(r.content, person);
  }
  for (const r of (db.query(
    "SELECT m.content, m.media FROM messages m JOIN topic_pinned_messages p ON p.message_id = m.id",
  ).all() as { content: string; media: string | null }[])) {
    pathsIn(r.media, live);
    pathsIn(r.content, live);
  }
  // A pinned chat keeps every attachment of its conversation, not only the pinned message.
  for (const r of (db.query(
    "SELECT m.content, m.media FROM messages m WHERE m.session_key IN (SELECT t.session_key FROM topics t JOIN topic_pinned_messages p ON p.topic_id = t.id WHERE t.archived = 0)",
  ).all() as { content: string; media: string | null }[])) {
    pathsIn(r.media, live);
    pathsIn(r.content, live);
  }
  const liveDirs = (db.query("SELECT DISTINCT project_path FROM topics WHERE archived = 0 AND project_path IS NOT NULL AND project_path != ''").all() as { project_path: string }[])
    .map((r) => resolve(r.project_path));
  for (const r of (db.query(
    "SELECT preview_image, description FROM tasks WHERE archived = 0 AND status != 'done'",
  ).all() as { preview_image: string | null; description: string | null }[])) {
    if (r.preview_image) live.add(resolve(r.preview_image));
    pathsIn(r.description, live);
  }
  for (const r of (db.query(
    "SELECT c.media, c.content FROM task_comments c JOIN tasks t ON t.id = c.task_id WHERE t.archived = 0 AND t.status != 'done'",
  ).all() as { media: string | null; content: string }[])) {
    pathsIn(r.media, live);
    pathsIn(r.content, live);
  }
  return { personPaths: person, livePaths: live, uploadDirs: [resolve(p.uploadsDir)], liveDirs };
}

/** The list of what would leave right now, with sizes: the view shown before anything moves. */
export async function previewCleanup(db: Database, p: MediaCleanupPaths, rule: CleanupRule = readCleanupRule(p), now = Date.now()): Promise<CleanupVerdict[]> {
  if (!existsSync(p.mediaDir)) return [];
  return planCleanup(await inventoryMedia(p.mediaDir), collectKeepContext(db, p), rule, now, sha1OfFile);
}

/** One round: plan, move to the Trash, remember. Does nothing while the rule is off. */
export async function runMediaCleanup(db: Database, p: MediaCleanupPaths, now = Date.now()): Promise<CleanupReport | null> {
  const rule = readCleanupRule(p);
  if (!rule.enabled) return null;
  const verdicts = await previewCleanup(db, p, rule, now);
  const report = await applyCleanup(verdicts, p.mediaDir, cleanupLogFile(p.dataDir), (path) => moveToTrash(path), now);
  console.log(`[media-cleanup] ${report.count} moved to the Trash, ${(report.freedBytes / 1048576).toFixed(0)} MB freed, ${report.failed} kept after a failure`);
  return report;
}

/** The date a path left, or null when the cleanup never took it. */
export function removedAt(dataDir: string, path: string): string | null {
  return readCleanupLog(cleanupLogFile(dataDir)).removed[resolve(path)] ?? null;
}

const SIX_HOURS = 6 * 60 * 60 * 1000;

/** Boot: a round shortly after start, then every six hours. A failure is logged and goes no further. */
export function startMediaCleanup(db: Database, p: MediaCleanupPaths): void {
  // Only the principal machine owns the attachments folder; a node or a retired role never trashes.
  const safeRun = () => void (getPrimaryRole()?.isPrimary() === false ? Promise.resolve(null) : runMediaCleanup(db, p)).catch((e) => console.warn("[media-cleanup] round failed:", e instanceof Error ? e.message : e));
  setTimeout(() => {
    safeRun();
    setInterval(safeRun, SIX_HOURS).unref?.();
  }, 5 * 60_000).unref?.();
}
