/**
 * The performance voices of the daily self-check: what a person feels (the app
 * stalling, slow clicks, a growing footprint) read from the logs the app
 * already writes, with fixed thresholds. Each red voice becomes one finding with
 * a stable key; the cures open (or reopen) ONE card per key.
 *
 *   - lag:<profile>   real loop stalls (> 1 s at load1 < 24), summed per profile
 *   - clicks:shell    click peaks reported by the desktop shell
 *   - memory:footprint  the footprint grew over the day
 *
 * Nothing here names a machine or a path of one person: the log files come from
 * the `topicsCheck` settings (`perfLogs`), with the app's own folder as default.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseLagLog, summarize } from "../../scripts/lag-by-profile";
import { parseSummaryLines, poolReports } from "../../scripts/check-inp-shell";

export interface PerfFinding {
  /** Stable cause key: the card fingerprint is built on it, so a return reopens the same card. */
  key: string;
  title: string;
  body: string;
}

export interface PerfThresholds {
  /** Total real stall time of one profile, over the window, that makes it red. */
  lagTotalMs: number;
  /** A click peak above this is red. */
  clickPeakMs: number;
  /** p95 above this is red. */
  clickP95Ms: number;
  /** Fewest interactions a click reading needs to be judged. */
  clickMinSamples: number;
  /** Footprint growth (MB) between the first and the last reading of the window. */
  memoryGrowthMB: number;
  /** ...and the growth as a ratio of the first reading. */
  memoryGrowthRatio: number;
}

export const PERF_THRESHOLDS: PerfThresholds = {
  lagTotalMs: 10_000, clickPeakMs: 3000, clickP95Ms: 200, clickMinSamples: 50, memoryGrowthMB: 1000, memoryGrowthRatio: 1.5,
};

export interface PerfInput {
  /** Text of the server logs (the `[LAG]` and `[client-trace]` lines). */
  serverLog: string;
  /** Lines of the memory footprint file (one JSON per line). */
  memoryLog: string;
  now: number;
}

/** `route: topics (loadTopics)` -> `loadTopics`; otherwise the name folded to a short slug. */
export function profileKey(profile: string): string {
  const paren = /\(([^)]+)\)\s*$/.exec(profile);
  const raw = paren ? paren[1]! : profile;
  return raw.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "") || "other";
}

export function lagFindings(log: string, now: number, t: PerfThresholds = PERF_THRESHOLDS): PerfFinding[] {
  const s = summarize(parseLagLog(log), { since: new Date(now - 24 * 3_600_000).toISOString(), maxLoad: 24, minMs: 1000 });
  return s.byProfile.filter((p) => p.totalMs >= t.lagTotalMs).map((p) => ({
    key: `lag:${profileKey(p.profile)}`,
    title: `Il server si blocca: ${p.profile}`, // allow-italian: board card title
    body: `Nelle ultime 24 ore ${p.count} blocchi del loop sopra 1 s (load1 sotto 24), ${Math.round(p.totalMs / 1000)} s in totale, il più lungo ${p.maxMs} ms, nel profilo «${p.profile}». Fonte: [LAG] e [LAG-PROFILE] del log del server (scripts/lag-by-profile.ts).`, // allow-italian: board card body
  }));
}

export function clickFindings(log: string, now: number, t: PerfThresholds = PERF_THRESHOLDS): PerfFinding[] {
  const pooled = poolReports(parseSummaryLines(log, now - 24 * 3_600_000));
  if (pooled.total < t.clickMinSamples) return [];
  const red = pooled.worst >= t.clickPeakMs || (pooled.p95Ms !== null && pooled.p95Ms >= t.clickP95Ms);
  if (!red) return [];
  return [{
    key: "clicks:shell",
    title: "I clic nell'app sono lenti", // allow-italian: board card title
    body: `Nelle ultime 24 ore, su ${pooled.total} gesti dell'app: p95 ${pooled.p95Ms ?? "?"} ms, picco ${pooled.worst} ms, ${pooled.slow} lenti. Fonte: righe inp-summary della shell (scripts/check-inp-shell.ts --source=shell).`, // allow-italian: board card body
  }];
}

export function memoryFindings(log: string, now: number, t: PerfThresholds = PERF_THRESHOLDS): PerfFinding[] {
  const rows: { at: number; totalMB: number }[] = [];
  for (const line of log.split("\n")) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line) as { at?: unknown; totalMB?: unknown };
      const at = typeof o.at === "string" ? Date.parse(o.at) : NaN;
      if (Number.isFinite(at) && typeof o.totalMB === "number" && at >= now - 24 * 3_600_000) rows.push({ at, totalMB: o.totalMB });
    } catch { /* a cut line is skipped */ }
  }
  if (rows.length < 2) return [];
  rows.sort((a, b) => a.at - b.at);
  const first = rows[0]!.totalMB;
  const last = rows[rows.length - 1]!.totalMB;
  if (last - first < t.memoryGrowthMB || last < first * t.memoryGrowthRatio) return [];
  return [{
    key: "memory:footprint",
    title: "I consumi di Topics crescono", // allow-italian: board card title
    body: `In 24 ore il peso complessivo è passato da ${first} MB a ${last} MB (${rows.length} letture). Fonte: memory-footprint.jsonl.`, // allow-italian: board card body
  }];
}

export function perfFindings(input: PerfInput, t: PerfThresholds = PERF_THRESHOLDS): PerfFinding[] {
  return [...lagFindings(input.serverLog, input.now, t), ...clickFindings(input.serverLog, input.now, t), ...memoryFindings(input.memoryLog, input.now, t)];
}

const MAX_LOG_BYTES = 64 * 1024 * 1024;
const readIf = (path: string): string => {
  try { return existsSync(path) && statSync(path).size <= MAX_LOG_BYTES ? readFileSync(path, "utf8") : ""; } catch { return ""; }
};

/** Reads the real files: `logs` are the server logs (settings), the footprint file sits in the app's home. */
export function readPerfInput(home: string, logs: readonly string[], now: number): PerfInput {
  return {
    serverLog: logs.map(readIf).join("\n"),
    memoryLog: readIf(join(home, "logs", "memory-footprint.jsonl")),
    now,
  };
}
