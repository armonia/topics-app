/**
 * The performance voices of the daily self-check: what a person feels (the app
 * stalling, slow clicks, a growing footprint) read from the logs the app
 * already writes, with fixed thresholds. Each red voice becomes one finding with
 * a stable key; the cures open (or reopen) ONE card per key.
 *
 *   - lag:<profile>   real loop stalls (> 1 s at load1 < 24), summed per profile
 *   - lag:stalls      too many of those stalls in all, when no profile alone is red
 *   - load:overload  stalls the lag voice leaves out (load1 >= 24), too many in a day
 *   - clicks:shell    click peaks reported by the desktop shell
 *   - memory:footprint  the footprint grew over the day
 *
 * Nothing here names a machine or a path of one person: the log files come from
 * the `topicsCheck` settings (`perfLogs`), with the app's own folder as default.
 */
import { closeSync, existsSync, openSync, readSync, readlinkSync, statSync } from "node:fs";
import { join } from "node:path";
import { isSleep, parseLagLog, summarize } from "../../scripts/lag-by-profile";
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
  /** Stalls above 1 s left out of the lag voice because load1 was high: this many in the window make the machine itself red. */
  overloadStalls: number;
  /** Real stalls above 1 s in the window, every profile together, that are red on their own. */
  lagStalls: number;
}

export const PERF_THRESHOLDS: PerfThresholds = {
  lagTotalMs: 10_000, clickPeakMs: 3000, clickP95Ms: 200, clickMinSamples: 50, memoryGrowthMB: 1000, memoryGrowthRatio: 1.5, overloadStalls: 20, lagStalls: 10,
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
  // «(other)» and «(no profile)» name no cause: a card for them would have nothing to cure.
  const byProfile = s.byProfile.filter((p) => p.totalMs >= t.lagTotalMs && !p.profile.startsWith("(")).map((p) => ({
    key: `lag:${profileKey(p.profile)}`,
    title: `Il server si blocca: ${p.profile}`, // allow-italian: board card title
    body: `Nelle ultime 24 ore ${p.count} blocchi del loop sopra 1 s (load1 sotto 24), ${Math.round(p.totalMs / 1000)} s in totale, il più lungo ${p.maxMs} ms, nel profilo «${p.profile}». Fonte: [LAG] e [LAG-PROFILE] del log del server (scripts/lag-by-profile.ts).`, // allow-italian: board card body
  }));
  // One slow dependency (the database) shows up under many profiles, none of
  // them heavy enough alone: the stalls are then counted together.
  const named = s.byProfile.some((p) => !p.profile.startsWith("("));
  if (byProfile.length || !named || s.realStalls < t.lagStalls) return byProfile;
  const worst = s.byProfile.slice(0, 5).map((p) => `${p.profile} ${p.count} (max ${p.maxMs} ms)`).join(", ");
  return [{
    key: "lag:stalls",
    title: "Il server si blocca spesso", // allow-italian: board card title
    body: `Nelle ultime 24 ore ${s.realStalls} blocchi del loop sopra 1 s (load1 sotto 24), sparsi fra più profili: ${worst}. Fonte: [LAG] e [LAG-PROFILE] del log del server; le query lente sono nelle righe [DB-SLOW].`, // allow-italian: board card body
  }];
}

/** The machine, not the server, was the bottleneck: the stalls the lag voice excludes by construction. */
export function overloadFindings(log: string, now: number, t: PerfThresholds = PERF_THRESHOLDS): PerfFinding[] {
  const since = now - 24 * 3_600_000;
  const over = parseLagLog(log).filter((e) => Date.parse(e.at) >= since && e.lagMs > 1000 && e.load1 >= 24 && !isSleep(e));
  if (over.length < t.overloadStalls) return [];
  const peak = over.reduce((a, e) => (e.load1 > a.load1 ? e : a));
  const culprit = summarize(over, { maxLoad: Infinity, minMs: 1000 }).byProfile.find((p) => !p.profile.startsWith("("));
  return [{
    key: "load:overload",
    title: "Il Mac è sovraccarico", // allow-italian: board card title
    body: `Nelle ultime 24 ore ${over.length} blocchi del loop sopra 1 s sono avvenuti con load1 sopra 24 (picco ${peak.load1} alle ${peak.at}), esclusi dal controllo dei blocchi. ${culprit ? `Profilo più presente nei blocchi: «${culprit.profile}» (${culprit.count}).` : "Nessun profilo del server spiega i blocchi: il carico viene da fuori, guarda processi, job e build in quella finestra."} Fonte: [LAG] del log del server.`, // allow-italian: board card body
  }];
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

/** The `[LOAD-TOP]` lines of the window (process groups taken while load1 was above the daily check's threshold). */
export function loadFindings(log: string, now: number): PerfFinding[] {
  const since = now - 24 * 3_600_000;
  const lines = log.split("\n").filter((l) => {
    if (!l.includes("[LOAD-TOP]")) return false;
    const at = Date.parse(l.slice(0, 24));
    return Number.isFinite(at) && at >= since;
  });
  if (!lines.length) return [];
  return [{
    key: "load:overload",
    title: "Il Mac è sovraccarico", // allow-italian: board card title
    body: `Nelle ultime 24 ore ${lines.length} fotografie dei processi con load1 sopra 24 (gruppi: comando x quanti : CPU : chi li ha avviati). Fonte: [LOAD-TOP] del log del server.\n\n${lines.slice(-20).join("\n")}`, // allow-italian: board card body
  }];
}

export function perfFindings(input: PerfInput, t: PerfThresholds = PERF_THRESHOLDS): PerfFinding[] {
  // One card per key: the [LOAD-TOP] snapshot names the culprits, the stall count is the fallback without it.
  const top = loadFindings(input.serverLog, input.now);
  const over = top.length ? [] : overloadFindings(input.serverLog, input.now, t);
  return [...top, ...over, ...lagFindings(input.serverLog, input.now, t), ...clickFindings(input.serverLog, input.now, t), ...memoryFindings(input.memoryLog, input.now, t)];
}

/** The lines the voices need: everything else of a log of hundreds of MB is never parsed. */
const WANTED = /\[LAG(?:-PROFILE)?\]|\[LOAD-TOP\]|inp-summary/;
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;
const CHUNK = 4 * 1024 * 1024;
/** How far back one file is read at most: a day of a busy server is far below this. */
const MAX_TAIL_BYTES = 256 * 1024 * 1024;
const yieldLoop = () => new Promise<void>((r) => setImmediate(r));

/**
 * The wanted lines of the last `windowMs` of a log, read from the END in chunks with the loop released between
 * them (a whole-file read and parse of a big log is itself a stall). It stops at the first chunk whose
 * timestamps are older than the window.
 */
export async function readLogTail(path: string, now: number, windowMs = 24 * 3_600_000): Promise<string> {
  let fd: number;
  let size: number;
  try { if (!existsSync(path)) return ""; size = statSync(path).size; fd = openSync(path, "r"); } catch { return ""; }
  const out: string[] = [];
  try {
    let end = size;
    let carry = "";
    const floor = Math.max(0, size - MAX_TAIL_BYTES);
    while (end > floor) {
      const start = Math.max(floor, end - CHUNK);
      const chunkBytes = Buffer.allocUnsafe(end - start);
      const n = readSync(fd, chunkBytes, 0, chunkBytes.length, start);
      const text = chunkBytes.toString("utf8", 0, n) + carry;
      const nl = start > floor ? text.indexOf("\n") : -1;
      carry = nl >= 0 ? text.slice(0, nl) : "";
      const body = nl >= 0 ? text.slice(nl + 1) : text;
      const lines = body.split("\n");
      for (let i = lines.length - 1; i >= 0; i--) if (WANTED.test(lines[i]!)) out.push(lines[i]!);
      const firstStamp = ISO.exec(body)?.[0];
      if (firstStamp && Date.parse(`${firstStamp}Z`) < now - windowMs - 3_600_000) break;
      end = start;
      await yieldLoop();
    }
    if (carry && WANTED.test(carry)) out.push(carry);
  } finally { closeSync(fd); }
  return out.reverse().join("\n");
}

/** Where this process writes its own stdout and stderr, when they are regular files (the service manager's log). */
export async function ownLogPaths(): Promise<string[]> {
  const found = new Set<string>();
  for (const fdNumber of [1, 2]) {
    try { found.add(readlinkSync(`/proc/self/fd/${fdNumber}`)); } catch { /* not Linux */ }
  }
  if (found.size === 0) {
    try {
      const p = Bun.spawn(["lsof", "-a", "-p", String(process.pid), "-d", "1,2", "-Fn"], { stdout: "pipe", stderr: "ignore", timeout: 5000 });
      for (const l of (await new Response(p.stdout).text()).split("\n")) if (l.startsWith("n/")) found.add(l.slice(1));
    } catch { /* no lsof: the settings name the files */ }
  }
  return [...found].filter((f) => { try { return statSync(f).isFile(); } catch { return false; } });
}

/** Reads the real files: `logs` are the server logs (settings; empty = the process's own stdout and stderr). */
export async function readPerfInput(home: string, logs: readonly string[], now: number): Promise<PerfInput> {
  const files = logs.length ? logs : await ownLogPaths();
  const parts: string[] = [];
  for (const f of files) parts.push(await readLogTail(f, now));
  return { serverLog: parts.join("\n"), memoryLog: await readLogTail2(join(home, "logs", "memory-footprint.jsonl")), now };
}

/** The footprint file is small (one line an hour): read whole. */
async function readLogTail2(path: string): Promise<string> {
  try { return existsSync(path) && statSync(path).size < 8 * 1024 * 1024 ? await Bun.file(path).text() : ""; } catch { return ""; }
}

/** One GET of the GitHub REST API: the path in, the body out (injected so the tests need no network). */
export type GhRun = (path: string) => Promise<string>;

/**
 * The speed checks of the CI that ran on the last push to main and said so when they did not measure
 * (a `::warning` whose title says "not measured" or "not run", in the CI's Italian wording). `repo` empty = off.
 */
export async function ciAbstentions(repo: string, gh: GhRun): Promise<PerfFinding[]> {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return [];
  try {
    const runs = JSON.parse(await gh(`repos/${repo}/actions/runs?branch=main&event=push&status=completed&per_page=1`)) as { workflow_runs?: { head_sha: string }[] };
    const sha = runs.workflow_runs?.[0]?.head_sha;
    if (!sha) return [];
    const checks = JSON.parse(await gh(`repos/${repo}/commits/${sha}/check-runs?per_page=100`)) as { check_runs?: { id: number; output?: { annotations_count?: number } }[] };
    const titles = new Set<string>();
    for (const c of checks.check_runs ?? []) {
      if (!c.output?.annotations_count) continue;
      const ann = JSON.parse(await gh(`repos/${repo}/check-runs/${c.id}/annotations`)) as { annotation_level?: string; title?: string }[];
      for (const a of ann) if (a.annotation_level === "warning" && a.title && /non misurato|non eseguito/i.test(a.title)) titles.add(a.title);
    }
    if (titles.size === 0) return [];
    return [{
      key: "ci:speed-abstained",
      title: "I controlli di velocità della CI non hanno misurato", // allow-italian: board card title
      body: `L'ultimo giro sul ramo principale (${sha.slice(0, 10)}) ha dichiarato: ${[...titles].join("; ")}. Un verde così non dice niente sulla velocità.`, // allow-italian: board card body
    }];
  } catch { return []; }
}

/** The real call: the public REST API, no token, bounded in time (a private repo simply answers nothing). */
export const realGh: GhRun = async (path) => {
  const res = await fetch(`https://api.github.com/${path}`, { headers: { accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`github ${res.status}`);
  return res.text();
};
