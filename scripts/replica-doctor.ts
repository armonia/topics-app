#!/usr/bin/env bun
/**
 * replica-doctor: what a Litestream replica is really worth right now.
 *
 *   bun scripts/replica-doctor.ts --replica <folder> [--db <file>] [--log <file>]
 *                                [--window 10] [--restore --config <file>]
 *
 * Why it exists: a replica can look alive for days with its continuous copy
 * dead. The service stays up, the folder keeps growing with snapshots, and
 * only a restore reveals that the last few hours were never copied. This reads
 * the three things that say it, and exits 1 when any of them is wrong:
 *
 *  1. the generation in progress: one single format, nothing empty or foreign
 *     (`server/lib/replica-health.ts` explains what each failure means);
 *  2. the lag: the newest segment against the last change of the live
 *     database, which must be inside `--window-seconds` (60 by default);
 *  3. with `--restore`: a real restore into a temporary folder, then
 *     `PRAGMA integrity_check` on what came out. Never the live database: the
 *     restore writes to a throwaway path and the replica is only read.
 *
 * Everything is a flag with no default path: the folders, the log and the
 * config belong to whoever runs it, not to this repository.
 */
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DEFAULT_REPLICA_LIMITS, judgeReplica, type ReplicaFile, type ReplicaGeneration } from "../server/lib/replica-health";

interface Args {
  replica: string;
  db?: string;
  log?: string;
  /** How far back in the log to look for error lines, in minutes. */
  window: number;
  /** How far the newest segment may trail the last database write. */
  windowSeconds: number;
  restore: boolean;
  config?: string;
}

const USAGE = "usage: bun scripts/replica-doctor.ts --replica <folder> [--db <file>] [--log <file>] [--window 10] [--window-seconds 60] [--restore --config <file>]";

function parseArgs(argv: string[]): Args {
  const out: Partial<Args> = { window: 10, windowSeconds: DEFAULT_REPLICA_LIMITS.maxWalLagMs / 1000, restore: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === "--replica" && value) { out.replica = value; i++; }
    else if (flag === "--db" && value) { out.db = value; i++; }
    else if (flag === "--log" && value) { out.log = value; i++; }
    else if (flag === "--config" && value) { out.config = value; i++; }
    else if (flag === "--window" && value) { out.window = Number(value); i++; }
    else if (flag === "--window-seconds" && value) { out.windowSeconds = Number(value); i++; }
    else if (flag === "--restore") out.restore = true;
    else throw new Error(`unknown or incomplete argument: ${flag}\n${USAGE}`);
  }
  if (!out.replica) throw new Error(USAGE);
  if (!Number.isFinite(out.window) || out.window! <= 0) throw new Error("--window wants a number of minutes");
  if (!Number.isFinite(out.windowSeconds) || out.windowSeconds! <= 0) throw new Error("--window-seconds wants a number of seconds");
  if (out.restore && !out.config) throw new Error("--restore needs --config: the restore runs with the same settings the service replicates with");
  return out as Args;
}

/** Every file under a folder, however deep: a generation may keep its segments in subfolders. */
function filesUnder(root: string): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(path));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

async function readFile(path: string, reportFrom: string): Promise<ReplicaFile> {
  const stats = statSync(path);
  // The head alone says the format, and reading only it keeps this cheap on a
  // replica holding thousands of segments.
  const head = stats.size === 0 ? [] : [...new Uint8Array(await Bun.file(path).slice(0, 32).arrayBuffer())];
  return { path: relative(reportFrom, path), bytes: stats.size, modifiedMs: stats.mtimeMs, head };
}

async function readGenerations(replica: string): Promise<ReplicaGeneration[]> {
  const root = join(replica, "generations");
  if (!existsSync(root)) return [];
  const out: ReplicaGeneration[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const base = join(root, entry.name);
    out.push({
      id: entry.name,
      wal: await Promise.all(filesUnder(join(base, "wal")).map((path) => readFile(path, replica))),
      snapshots: await Promise.all(filesUnder(join(base, "snapshots")).map((path) => readFile(path, replica))),
    });
  }
  return out;
}

function parseLogTime(line: string): number | null {
  const stamp = /\btime=([0-9T:.+\-Z]+)/.exec(line)?.[1];
  if (!stamp) return null;
  const at = Date.parse(stamp);
  return Number.isFinite(at) ? at : null;
}

async function errorLinesInWindow(logPath: string, windowMinutes: number, nowMs: number): Promise<string[]> {
  if (!existsSync(logPath)) throw new Error(`no service log at ${logPath}`);
  const since = nowMs - windowMinutes * 60_000;
  const text = await Bun.file(logPath).text();
  return text
    .split("\n")
    .filter((line) => line.includes("level=ERROR"))
    .filter((line) => { const at = parseLogTime(line); return at === null || at >= since; });
}

/** A real restore into a throwaway folder, then the integrity check on what came out. */
function restoreCheck(config: string, db: string): { ok: boolean; detail: string } {
  const out = mkdtempSync(join(tmpdir(), "replica-doctor-"));
  const target = join(out, "restored.db");
  try {
    const restored = spawnSync("litestream", ["restore", "-config", config, "-o", target, db], { encoding: "utf-8", timeout: 10 * 60_000 });
    if (restored.status !== 0) return { ok: false, detail: `restore exit ${restored.status}: ${(restored.stderr || restored.stdout || "").trim().split("\n").slice(-2).join(" ")}` };
    const opened = new Database(target, { readonly: true });
    try {
      const verdict = (opened.query("PRAGMA integrity_check").get() as { integrity_check?: string } | null)?.integrity_check;
      const rows = (opened.query("SELECT COUNT(*) AS n FROM sqlite_schema").get() as { n: number }).n;
      return { ok: verdict === "ok", detail: `integrity_check ${verdict ?? "no answer"}, ${rows} objects in the schema` };
    } finally {
      opened.close();
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

function describeAge(ms: number | null): string {
  if (ms === null) return "none";
  const seconds = Math.round(ms / 1000);
  if (seconds < 120) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  return minutes < 120 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`;
}

async function main(): Promise<number> {
  const args = parseArgs(Bun.argv.slice(2));
  const nowMs = Date.now();
  const generations = await readGenerations(args.replica);
  const serviceErrorLines = args.log ? await errorLinesInWindow(args.log, args.window, nowMs) : [];
  const databaseModifiedMs = args.db ? statSync(args.db).mtimeMs : null;

  const verdict = judgeReplica({ generations, databaseModifiedMs, serviceErrorLines, nowMs }, { maxWalLagMs: args.windowSeconds * 1000 });

  console.log(`replica: ${args.replica}`);
  console.log(`generations: ${generations.length}, in progress: ${verdict.generation ?? "none"}`);
  console.log(`newest segment: ${describeAge(verdict.walAgeMs)}, newest snapshot: ${describeAge(verdict.snapshotAgeMs)}`);
  console.log(`formats inside it: ${verdict.formats.join(", ") || "none"}`);
  if (args.log) console.log(`error lines in the last ${args.window} min: ${serviceErrorLines.length}`);
  if (verdict.diagnosis) console.log(`cause: ${verdict.diagnosis.failure} - ${verdict.diagnosis.cause}`);

  let restoreFailed = false;
  if (args.restore) {
    const db = args.db;
    if (!db) throw new Error("--restore needs --db too: the restore asks the replica for that database");
    const check = restoreCheck(args.config!, db);
    console.log(`restore into a temporary folder: ${check.ok ? "ok" : "FAILED"} (${check.detail})`);
    restoreFailed = !check.ok;
  }

  for (const reason of verdict.reasons) console.log(`BROKEN: ${reason}`);
  if (verdict.healthy && !restoreFailed) {
    console.log("the replica is alive: the copy is current, one format, no error line in the window.");
    return 0;
  }
  return 1;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => { console.error(error instanceof Error ? error.message : String(error)); process.exit(2); },
);
