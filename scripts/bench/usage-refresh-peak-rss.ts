/**
 * How much memory one usage refresh moves through the server's heap.
 *
 * The quota endpoint rebuilds its answer at most once a minute
 * (`PROJECT_QUOTA_TTL_MS`), and that rebuild walks every Claude Code
 * transcript of the window (`collectProjectCalls` -> `readTranscript`). On a
 * machine with a week of transcripts that is gigabytes of JSONL, so the
 * question this bench answers is: what is the PEAK resident size of a process
 * that does one refresh, and does it grow with the corpus or stay flat?
 *
 * Run it by hand (nothing imports it):
 *   bun scripts/bench/usage-refresh-peak-rss.ts --mb 1024 --files 24
 *   bun scripts/bench/usage-refresh-peak-rss.ts --mb 1024 --refreshes 3 --keep
 *
 * Peak RSS comes from `VmHWM` in /proc/self/status (Linux): the real high
 * water mark of the process, not a sample that a synchronous parse can hide.
 * On a kernel without /proc it falls back to the RSS read after the run and
 * says so, which is a floor, not a peak.
 */
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listTranscripts } from "../../server/usage/project-calls";
import { readTranscript, startTranscriptPass, TRANSCRIPT_PASS_BUDGET_BYTES } from "../../server/usage/transcript-calls";

function arg(name: string, fallback: number): number {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = Number(process.argv[i + 1]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

/** Peak resident size of this process in bytes, and whether it is a true peak. */
function peakRss(): { bytes: number; exact: boolean } {
  try {
    const status = readFileSync("/proc/self/status", "utf8");
    const kb = /VmHWM:\s+(\d+) kB/.exec(status)?.[1];
    if (kb) return { bytes: Number(kb) * 1024, exact: true };
  } catch { /* no /proc here */ }
  return { bytes: process.memoryUsage.rss(), exact: false };
}

/**
 * Forgets the peak the process reached so far, so the corpus the bench writes
 * cannot be mistaken for the refresh's own peak. Linux only; elsewhere the
 * numbers stay cumulative and the output says it.
 */
function resetPeakRss(): boolean {
  try { writeFileSync("/proc/self/clear_refs", "5"); return true; } catch { return false; }
}

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(0)} MB`;

/**
 * A transcript shaped like Claude Code's: assistant lines carrying `usage`,
 * padded with the long text blocks a real turn has, plus the user and tool
 * lines a refresh must skip. One line in six is a priced call, which is what
 * the real files look like.
 */
function writeCorpus(dir: string, files: number, bytesPerFile: number): { lines: number; bytes: number } {
  const filler = "x".repeat(4096);
  let lines = 0;
  let bytes = 0;
  for (let f = 0; f < files; f++) {
    const sessionId = `bench-session-${String(f).padStart(4, "0")}`;
    const folder = join(dir, `project-${f % 4}`);
    mkdirSync(folder, { recursive: true });
    const path = join(folder, `${sessionId}.jsonl`);
    writeFileSync(path, "");
    // Flushed in batches: a bench that builds the whole file in memory would
    // report its own peak instead of the refresh's.
    let batch: string[] = [];
    let batchBytes = 0;
    let written = 0;
    let i = 0;
    while (written < bytesPerFile) {
      const ts = new Date(Date.now() - (i % 1000) * 60_000).toISOString();
      const line = i % 6 === 0
        ? JSON.stringify({ type: "assistant", uuid: `${sessionId}-${i}`, timestamp: ts, cwd: folder, message: { id: `msg-${sessionId}-${i}`, model: "claude-opus-5", usage: { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 2_000 }, content: [{ type: "text", text: filler }] } })
        : JSON.stringify({ type: i % 2 === 0 ? "user" : "tool_result", uuid: `${sessionId}-${i}`, timestamp: ts, cwd: folder, content: filler });
      batch.push(line);
      batchBytes += line.length + 1;
      written += line.length + 1;
      lines++;
      i++;
      if (batchBytes >= 4 * 1024 * 1024) {
        appendFileSync(path, `${batch.join("\n")}\n`);
        batch = [];
        batchBytes = 0;
      }
    }
    if (batch.length) appendFileSync(path, `${batch.join("\n")}\n`);
    bytes += written;
  }
  return { lines, bytes };
}

const files = Math.max(1, Math.round(arg("files", 24)));
const totalMb = arg("mb", 512);
const refreshes = Math.max(1, Math.round(arg("refreshes", 2)));
const keep = process.argv.includes("--keep");
// `--budget-mb inf` reproduces the shape before the cap: one pass parses the
// whole backlog, which is what this bench was written to measure.
const budgetRaw = process.argv[process.argv.indexOf("--budget-mb") + 1];
const budget = process.argv.includes("--budget-mb")
  ? (budgetRaw === "inf" ? Infinity : Math.max(0, Number(budgetRaw)) * 1024 * 1024)
  : TRANSCRIPT_PASS_BUDGET_BYTES;

const root = mkdtempSync(join(tmpdir(), "usage-refresh-rss-"));
try {
  const corpus = writeCorpus(root, files, Math.round((totalMb * 1024 * 1024) / files));
  const beforeBuild = peakRss();
  console.log(`corpus: ${files} files, ${mb(corpus.bytes)}, ${corpus.lines} lines, in ${root}`);
  console.log(`peak RSS after writing the corpus: ${mb(beforeBuild.bytes)}`);
  if (resetPeakRss()) console.log("peak forgotten: what follows is the refresh's own");

  console.log(`budget per refresh: ${Number.isFinite(budget) ? mb(budget) : "unbounded (the shape before the cap)"}`);
  for (let r = 1; r <= refreshes; r++) {
    const t0 = performance.now();
    let calls = 0;
    // The refresh's own walk: every transcript of the window, in one pass.
    startTranscriptPass(budget);
    for (const file of listTranscripts(root)) calls += readTranscript(file.path).length;
    const peak = peakRss();
    const now = process.memoryUsage.rss();
    console.log(
      `refresh ${r}: ${calls} calls, ${(performance.now() - t0).toFixed(0)} ms, ` +
      `RSS now ${mb(now)}, peak${peak.exact ? "" : " (floor, no /proc)"} ${mb(peak.bytes)}`,
    );
  }
  // What a full GC cannot give back is what the refresh RETAINS; the rest was
  // parse garbage the heap had grown for.
  Bun.gc(true);
  const kept = process.memoryUsage.rss();
  const peak = peakRss();
  console.log(`RSS after a full GC: ${mb(kept)} (retained, the rest was parse garbage)`);
  console.log(`\nPEAK RSS ${mb(peak.bytes)} for ${mb(corpus.bytes)} of transcripts (ratio ${(peak.bytes / corpus.bytes).toFixed(2)}x)`);
} finally {
  if (keep) console.log(`corpus kept in ${root}`);
  else rmSync(root, { recursive: true, force: true });
}
