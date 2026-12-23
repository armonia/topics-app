#!/usr/bin/env bun
/**
 * MEASURES the real data folder against the real database and exits non-zero
 * when either the overall ratio or a per-folder cap is over budget — the
 * automatic half of G5 (`server/lib/disk-budget.ts` is the pure half it
 * calls into, the one the tests drive with numbers instead of a disk).
 *
 * Before measuring, it also fights the two known growers:
 *   - LOGS: any file older than `TOPICS_LOG_RETENTION_DAYS` (default 14)
 *     under `~/.topics/logs` is deleted (`server/lib/log-retention.ts`).
 *   - AGENT TRANSCRIPTS: the dominant grower on 2026-11-22 (26.89 GB) — every
 *     `.jsonl` under `<app data>/agents/*\/sessions` older than
 *     `TOPICS_TRANSCRIPT_COMPRESS_DAYS` (default 7) is gzipped IN PLACE, never
 *     deleted (`server/lib/transcript-retention.ts`).
 *   - AUTOMATIC DB COPIES in `db-backups` (`topics-pre-<hash>[-<hash>]-<date>.db`): only the
 *     newest `TOPICS_BACKUP_KEEP` (default 3) stay, and only copies at least 7 days old expire;
 *     they are MOVED to `<home>/trash`, which empties itself after 7 days. Named copies and
 *     `backups` are never touched.
 *   - PRE-RESTART DB COPIES in `<data>/backups` (`topics-YYYY-MM-DD-hhmm-pre-<hash>.db[.zst]`,
 *     written by the jarvis single-restart script): same rule, newest `TOPICS_BACKUP_KEEP` and never under
 *     7 days, moved to `<home>/trash`. The daily `topics-YYYY-MM-DD.db.zst` keep their own rule.
 *   - MEDIA stays opt-in (`server/lib/media-retention.ts`): a file here can be
 *     referenced by a live message or task preview, and this script never
 *     opens the live database to check, so nothing is deleted unless an
 *     operator sets `TOPICS_MEDIA_RETENTION_DAYS` themselves.
 * So a report run daily actually fights the growth instead of only naming it.
 *
 * Usage:  bun run scripts/disk-budget-check.ts
 *         bun run scripts/disk-budget-check.ts --json
 *         bun run scripts/disk-budget-check.ts --dry-run   lists what it would prune, touches nothing
 *
 * Exit code: 0 within budget, 1 over budget.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync, unlinkSync, readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { join } from "node:path";
import { resolveAppDataDir, resolveDataDir, resolveStateDir, LIVE_REPO_ROOT } from "../server/lib/data-dir";
import { topicsHome } from "../server/services/daemon-state";
import { diskBudgetConfig, evaluateDiskBudget, type DiskBudgetFolder, type DiskBudgetSample } from "../server/lib/disk-budget";
import { expiredLogFiles, logRetentionDays } from "../server/lib/log-retention";
import { filesToCompress, transcriptCompressDays, type TranscriptFileStat } from "../server/lib/transcript-retention";
import { backupKeepCount } from "../server/lib/backup-retention";
import { pruneOldBackups, pruneRestartCopies, purgeTrash, TRASH_DAYS } from "../server/lib/backup-prune";
import { expiredMediaFiles, mediaRetentionDays, type MediaFileStat } from "../server/lib/media-retention";

/** `--dry-run`: every prune only lists, so the first run of a freshly installed job can be read beforehand. */
const DRY_RUN = process.argv.includes("--dry-run");

function du(path: string): number {
  try {
    const out = execFileSync("du", ["-sk", path], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return parseInt(out.split(/\s+/)[0] ?? "0", 10) * 1024;
  } catch {
    return 0;
  }
}

function growth(perDay: number | null): string {
  if (perDay === null) return "";
  return `  ${perDay >= 0 ? "+" : "-"}${human(Math.abs(perDay))}/day`;
}

function human(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

/** Deletes files under `dir` whose mtime is older than the configured retention. Not recursive: a log directory is flat. */
function pruneExpiredLogs(dir: string, env: NodeJS.ProcessEnv): string[] {
  if (!existsSync(dir)) return [];
  const retentionDays = logRetentionDays(env);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const files = entries.flatMap((name) => {
    const path = join(dir, name);
    try {
      const stat = statSync(path);
      return stat.isFile() ? [{ id: path, mtimeMs: stat.mtimeMs }] : [];
    } catch {
      return [];
    }
  });
  const expired = expiredLogFiles(files, Date.now(), retentionDays);
  if (DRY_RUN) return expired;
  for (const path of expired) {
    try { unlinkSync(path); } catch { /* best effort: a concurrent writer wins */ }
  }
  return expired;
}

/** Every regular file under `dir`, at any depth. Not following symlinks: `du` already counts their target where it lives. */
function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries.flatMap((name) => {
    const path = join(dir, name);
    try {
      const stat = statSync(path);
      if (stat.isDirectory()) return walkFiles(path);
      return stat.isFile() ? [path] : [];
    } catch {
      return [];
    }
  });
}

/**
 * The mtime, or null when the file vanished after the walk listed it. Live folders lose files while a long scan
 * runs: on 2026-12-23 one deleted screenshot threw ENOENT and the whole check, caps and report included, died there.
 */
function mtimeOf(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Gzips every `.jsonl` under `agentsRoot/<agent>/sessions` older than the configured
 * cutoff, in place: the original is removed only after its `.gz` is written.
 * Only the `sessions` folders: the rest of `agentsRoot` is each agent's own
 * workspace (state, fixtures, outreach lists) that scripts read back as plain
 * JSONL. On 2026-11-25 the live folder had no `sessions` folder at all and 29
 * workspace `.jsonl` files past the cutoff: walking the whole folder would have
 * compressed exactly those, and walked 29 GB of media and browser profiles to do it.
 */
function compressExpiredTranscripts(agentsRoot: string, env: NodeJS.ProcessEnv): string[] {
  let agents: string[] = [];
  try { agents = readdirSync(agentsRoot); } catch { /* no agents folder, nothing to compress */ }
  const files: TranscriptFileStat[] = agents
    .flatMap((agent) => walkFiles(join(agentsRoot, agent, "sessions")))
    .filter((path) => path.endsWith(".jsonl") || path.endsWith(".jsonl.gz"))
    .flatMap((path) => {
      const mtimeMs = mtimeOf(path);
      return mtimeMs === null ? [] : [{ id: path, mtimeMs, compressed: path.endsWith(".gz") }];
    });
  const compressDays = transcriptCompressDays(env);
  const toCompress = filesToCompress(files, Date.now(), compressDays);
  if (DRY_RUN) return toCompress;
  for (const path of toCompress) {
    try {
      const gz = gzipSync(readFileSync(path));
      writeFileSync(`${path}.gz`, gz);
      unlinkSync(path);
    } catch { /* best effort: a concurrent writer wins, nothing is removed without its .gz landing first */ }
  }
  return toCompress;
}

/** Opt-in only: see `server/lib/media-retention.ts`. Disabled (returns `[]`) unless `TOPICS_MEDIA_RETENTION_DAYS` is set. */
function pruneExpiredMedia(mediaDir: string, env: NodeJS.ProcessEnv): string[] {
  const retentionDays = mediaRetentionDays(env);
  if (retentionDays <= 0) return [];
  const files: MediaFileStat[] = walkFiles(mediaDir).flatMap((path) => {
    const mtimeMs = mtimeOf(path);
    return mtimeMs === null ? [] : [{ id: path, mtimeMs }];
  });
  const expired = expiredMediaFiles(files, Date.now(), retentionDays);
  if (DRY_RUN) return expired;
  for (const path of expired) {
    try { unlinkSync(path); } catch { /* best effort: a concurrent writer wins */ }
  }
  return expired;
}

const stateDir = resolveStateDir(LIVE_REPO_ROOT);
const dataDir = resolveDataDir(stateDir);
const appDataDir = resolveAppDataDir();
const home = topicsHome();

const dbBytes = ["topics.db", "topics.db-wal", "topics.db-shm"]
  .map((name) => join(dataDir, name))
  .filter(existsSync)
  .reduce((sum, p) => sum + du(p), 0);

// With no database the ratio is 0 and any weight beside it reads "within
// budget": that happens when run from a worktree, whose dataDir does not exist.
// Stop and say where it looked instead.
if (dbBytes === 0) {
  console.error(`disk-budget: no live database in ${dataDir}; run it from the live checkout or set DATA_DIR`);
  process.exit(2);
}

const prunedLogs = pruneExpiredLogs(join(home, "logs"), process.env);
const compressedTranscripts = compressExpiredTranscripts(join(appDataDir, "agents"), process.env);
const prunedBackups = pruneOldBackups(home, process.env, Date.now(), { dryRun: DRY_RUN });
const prunedRestartCopies = pruneRestartCopies(join(dataDir, "backups"), home, process.env, Date.now(), { dryRun: DRY_RUN });
const purgedTrash = purgeTrash(home, Date.now(), { dryRun: DRY_RUN });
const prunedMedia = pruneExpiredMedia(join(home, "media"), process.env);

/**
 * Folders outside the database. EVERY one counts toward the ratio: the card
 * measures the whole data folder, user work included. Folders that grew
 * unbounded carry a default cap (`DEFAULT_FOLDER_CAPS`).
 */
const CANDIDATE_FOLDERS: [string, string][] = [
  ["agents", join(appDataDir, "agents")],
  ["workspace", join(appDataDir, "workspace")],
  ["chromium-sidecar", join(appDataDir, "chromium-sidecar")],
  ["logs", join(home, "logs")],
  ["media", join(home, "media")],
  ["backups", join(home, "backups")],
  ["db-backups", join(home, "db-backups")],
  ["data-backups", join(dataDir, "backups")],
  ["ui-state-backups", join(home, "ui-state-backups")],
  ["trash", join(home, "trash")],
];

const folders: DiskBudgetFolder[] = CANDIDATE_FOLDERS
  .filter(([, path]) => existsSync(path))
  .map(([name, path]) => ({ name, bytes: du(path) }));

/** Last measurement per folder, kept beside the data so the next run can say bytes per day. */
const historyPath = join(home, "disk-budget-history.json");
function readPrevious(): Record<string, DiskBudgetSample> {
  try {
    const raw = JSON.parse(readFileSync(historyPath, "utf8")) as { at?: number; folders?: Record<string, number> };
    if (typeof raw.at !== "number" || !raw.folders) return {};
    const at = raw.at;
    return Object.fromEntries(Object.entries(raw.folders).map(([name, bytes]) => [name, { at, bytes }]));
  } catch {
    return {};
  }
}
const previous = readPrevious();

const config = diskBudgetConfig(process.env, folders.map((f) => f.name));
const result = evaluateDiskBudget(dbBytes, folders, config, previous);

// Sampled at most about once a day so "per day" compares against a stable baseline.
if (!DRY_RUN && Object.values(previous).every((p) => Date.now() - p.at >= 20 * 3_600_000)) {
  try {
    // `samples` keeps the last 60 daily readings: a single sample said "+1.6 GB/day" but never
    // which folder grew over the month (2026-12-04, eighth disk cleanup in a month).
    let samples: { at: number; folders: Record<string, number> }[] = [];
    try {
      samples = (JSON.parse(readFileSync(historyPath, "utf8")) as { samples?: typeof samples }).samples ?? [];
    } catch { /* first run */ }
    const latest = { at: Date.now(), folders: Object.fromEntries(folders.map((f) => [f.name, f.bytes])) };
    writeFileSync(historyPath, JSON.stringify({ ...latest, samples: [...samples, latest].slice(-60) }));
  } catch { /* history is a convenience, never a reason to fail the check */ }
}

if (process.argv.includes("--json")) {
  console.log(JSON.stringify({ ...result, prunedLogs, compressedTranscripts, prunedMedia, prunedBackups, prunedRestartCopies, purgedTrash, dryRun: DRY_RUN }));
} else {
  console.log(`database           ${human(result.dbBytes)}`);
  console.log(`outside database   ${human(result.outsideBytes)}  (ratio ${result.ratio.toFixed(2)}x, cap ${result.ratioCap}x)${result.ratioOverCap ? "  OVER BUDGET" : ""}`);
  for (const f of result.folders) {
    const cap = f.capBytes !== null ? `, cap ${human(f.capBytes)}` : "";
    console.log(`  ${f.name.padEnd(18)} ${human(f.bytes).padStart(9)}${cap}${f.overCap ? "  OVER CAP" : ""}${growth(f.growthPerDay)}`);
  }
  const verb = DRY_RUN ? "WOULD " : "";
  if (DRY_RUN) console.log("\n--dry-run: nothing below was touched");
  if (prunedLogs.length > 0) {
    console.log(`\n${verb}prune ${prunedLogs.length} log file(s) older than ${logRetentionDays(process.env)} days`);
  }
  if (compressedTranscripts.length > 0) {
    console.log(`${verb}compress ${compressedTranscripts.length} agent transcript(s) older than ${transcriptCompressDays(process.env)} days`);
  }
  if (prunedBackups.length > 0) {
    console.log(`${verb}move ${prunedBackups.length} automatic database file(s) beyond the newest ${backupKeepCount(process.env)} (TOPICS_BACKUP_KEEP) to the trash, kept ${TRASH_DAYS} days`);
  }
  if (prunedRestartCopies.length > 0) {
    console.log(`${verb}move ${prunedRestartCopies.length} pre-restart database file(s) in data/backups beyond the newest ${backupKeepCount(process.env)} to the trash, kept ${TRASH_DAYS} days`);
    if (DRY_RUN) for (const p of prunedRestartCopies) console.log(`  ${p}`);
  }
  if (DRY_RUN && purgedTrash.length > 0) console.log(`WOULD empty ${purgedTrash.length} trash day folder(s) older than ${TRASH_DAYS} days`);
  if (prunedMedia.length > 0) {
    console.log(`${verb}prune ${prunedMedia.length} media file(s) older than ${mediaRetentionDays(process.env)} days (opt-in, TOPICS_MEDIA_RETENTION_DAYS set)`);
  }
  console.log(result.ok ? "\nwithin budget" : "\nOVER BUDGET");
}

process.exit(result.ok ? 0 : 1);
