#!/usr/bin/env bun
// Also imported by the server daily check (server/services/topics-check-perf.ts): keep it free of top-level side effects.
/**
 * WHICH PROFILE COSTS THE MOST LOOP TIME: the `[LAG]` ms of a server log,
 * summed per profile.
 *
 * Each `[LAG] loop stopped Nms ...` line may be followed by a
 * `[LAG-PROFILE] ...` line with the same timestamp (`TOPICS_LAG_PROFILE=1`,
 * at most a dozen an hour). The profile's `under:` frames say which phase
 * held the loop; this script maps them onto the known profiles of the
 * 16/12/2026 hunt (dispatcher, route, keep-awake/vacuum, ...) and sums the
 * lag per profile, so the cure goes to the heaviest one, not to the loudest.
 *
 * Left out of the sums, and counted apart:
 *   - lines above `--max-load` (default 24): a machine that busy stalls anyone;
 *   - sleep: a long stall (>= 10 s) that burned almost no CPU (< 2% of it) is
 *     the Mac asleep with the lid closed, not the server (pmset «Clamshell Sleep»).
 *
 * It also answers the bar of the card: how many `[LAG]` lines above 1 s at
 * load1 below `--max-load` fall in the window. Zero over an awake hour is the pass.
 *
 * Usage:
 *   bun run scripts/lag-by-profile.ts <log>... [--since ISO] [--until ISO]
 *                                     [--max-load 24] [--min-ms 1000] [--min-cpu 0.8] [--json]
 * With no file it reads stdin.
 */

export interface LagEntry {
  at: string;
  lagMs: number;
  load1: number;
  /** CPU the process burned during the stall, `null` when the line printed `?`. */
  cpuMs: number | null;
  /** `label -> percent` of the `under:` part of the matching profile line. */
  under: Map<string, number> | null;
}

/**
 * A known profile: its name and the frame substrings that identify it.
 * `generic` marks a frame every request runs under; `router` one that a whole
 * router runs under: it names the stall only when no specific rule matches,
 * and wins over a generic one.
 */
export interface ProfileRule { name: string; markers: string[]; generic?: boolean; router?: boolean }

export const PROFILE_RULES: ProfileRule[] = [
  { name: "dispatcher", markers: ["notifyMemoryQueue", "task-dispatcher-queue.ts", "task-dispatcher-tick.ts", "dispatch-memory-queue.ts"] },
  { name: "route: icon allowlist", markers: ["iconAllowedDirs", "routes/projects.ts"] },
  { name: "route: topics PATCH", markers: ["topics-update.ts"] },
  { name: "keep-awake/vacuum", markers: ["whatIsStillWorking", "quiescence.ts", "db-incremental-vacuum.ts", "parked-asks.ts", "timers-shutdown.ts"] },
  { name: "rowsToTasks", markers: ["shared-task-mapping.ts"] },
  { name: "worktree-gc planRoot", markers: ["worktree-gc-root-pass.ts"] },
  { name: "schedule engine", markers: ["schedule/engine.ts"] },
  { name: "machines-overview", markers: ["machines-overview.ts"] },
  { name: "system-health", markers: ["system-health.ts"] },
  { name: "restart rehydrate", markers: ["reattach.ts"] },
  // `GET /api/topics` and the other topics routes (create, resume, bulk
  // archive) that built every topic with `loadTopics`. The router frame also
  // sits above the PATCH (topics-update.ts), which keeps its own name.
  { name: "route: topics (loadTopics)", markers: ["topicsRouter", "routes/topics.ts", "loadTopics"], router: true },
  // Every HTTP request runs under the route table: it names a profile only
  // when nothing more specific does.
  { name: "route: other", markers: ["dispatchRouteTable", "route-table.ts"], generic: true },
];

const LAG_RE = /^(\S+) \[LAG\] loop stopped (\d+)ms\b.*?\bload1=([\d.]+)(?:.*?\bcpu=(\+?\d+ms|\?))?/;
const PROFILE_RE = /^(\S+) \[LAG-PROFILE\] .*?\| under: (.*)$/;

function parseUnder(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const part of text.split(/,\s+/)) {
    const m = /^(.*\S)\s+(\d+)%$/.exec(part.trim());
    if (m) out.set(m[1]!, Number(m[2]));
  }
  return out;
}

/** The `[LAG]` lines of a log, each with the profile printed at its instant. */
export function parseLagLog(text: string): LagEntry[] {
  const entries: LagEntry[] = [];
  for (const raw of text.split("\n")) {
    // Tolerate a prefix (launchd, a tee'd stream): start at the timestamp.
    const line = raw.replace(/^.*?(?=\d{4}-\d{2}-\d{2}T\S+ \[LAG)/, "");
    const lag = LAG_RE.exec(line);
    if (lag) {
      const cpu = lag[4];
      entries.push({
        at: lag[1]!,
        lagMs: Number(lag[2]),
        load1: Number(lag[3]),
        cpuMs: cpu === undefined || cpu === "?" ? null : Number(cpu.replace(/[+ms]/g, "")),
        under: null,
      });
      continue;
    }
    const prof = PROFILE_RE.exec(line);
    if (prof) {
      const last = entries[entries.length - 1];
      if (last && last.at === prof[1] && last.under === null) last.under = parseUnder(prof[2]!);
    }
  }
  return entries;
}

/**
 * The profile a stall belongs to: the most specific rule wins (specific, then
 * router, then generic), and among equals the one with the highest share.
 */
export function classify(under: Map<string, number> | null, rules: ProfileRule[] = PROFILE_RULES): string {
  if (!under) return "(no profile)";
  const rank = (rule: ProfileRule) => (rule.generic ? 0 : rule.router ? 1 : 2);
  let best: { name: string; pct: number; rank: number } | null = null;
  for (const rule of rules) {
    let pct = 0;
    for (const [label, share] of under) if (rule.markers.some((m) => label.includes(m))) pct = Math.max(pct, share);
    if (pct === 0) continue;
    const r = rank(rule);
    if (!best || r > best.rank || (r === best.rank && pct > best.pct)) best = { name: rule.name, pct, rank: r };
  }
  return best?.name ?? "(other)";
}

export function isSleep(e: LagEntry): boolean {
  return e.lagMs >= 10_000 && e.cpuMs !== null && e.cpuMs < e.lagMs * 0.02;
}

export interface LagSummary {
  window: { since: string | null; until: string | null; maxLoad: number; minMs: number };
  /** `[LAG]` lines above `minMs` at load1 below `maxLoad`, sleep left out: the bar. */
  realStalls: number;
  sleepStalls: number;
  overLoadStalls: number;
  /** Stalls left out by `minCpuShare`: waiting, not server work. */
  lowCpuStalls: number;
  byProfile: Array<{ profile: string; count: number; totalMs: number; maxMs: number }>;
}

export function summarize(entries: LagEntry[], opts: { since?: string | null; until?: string | null; maxLoad?: number; minMs?: number; minCpuShare?: number } = {}): LagSummary {
  const maxLoad = opts.maxLoad ?? 24;
  const minMs = opts.minMs ?? 1000;
  const minCpuShare = opts.minCpuShare ?? 0;
  const since = opts.since ? Date.parse(opts.since) : null;
  const until = opts.until ? Date.parse(opts.until) : null;
  let sleepStalls = 0;
  let overLoadStalls = 0;
  let lowCpuStalls = 0;
  const sums = new Map<string, { count: number; totalMs: number; maxMs: number }>();
  for (const e of entries) {
    const t = Date.parse(e.at);
    if (since !== null && t < since) continue;
    if (until !== null && t >= until) continue;
    if (e.lagMs <= minMs) continue;
    if (isSleep(e)) { sleepStalls++; continue; }
    // Only stalls the server's own synchronous work explains: CPU burned is
    // at least this share of the stall (a line with no cpu reading stays out).
    if (minCpuShare > 0 && (e.cpuMs === null || e.cpuMs < e.lagMs * minCpuShare)) { lowCpuStalls++; continue; }
    if (e.load1 >= maxLoad) { overLoadStalls++; continue; }
    const name = classify(e.under);
    const s = sums.get(name) ?? { count: 0, totalMs: 0, maxMs: 0 };
    s.count++; s.totalMs += e.lagMs; s.maxMs = Math.max(s.maxMs, e.lagMs);
    sums.set(name, s);
  }
  const byProfile = [...sums.entries()]
    .map(([profile, s]) => ({ profile, ...s }))
    .sort((a, b) => b.totalMs - a.totalMs);
  return {
    window: { since: opts.since ?? null, until: opts.until ?? null, maxLoad, minMs },
    realStalls: byProfile.reduce((n, p) => n + p.count, 0),
    sleepStalls,
    overLoadStalls,
    lowCpuStalls,
    byProfile,
  };
}

function render(s: LagSummary): string {
  const rows = s.byProfile.map((p) => `${String(p.totalMs).padStart(9)} ms  ${String(p.count).padStart(4)} lines  max ${String(p.maxMs).padStart(7)} ms  ${p.profile}`);
  return [
    `window: ${s.window.since ?? "start"} .. ${s.window.until ?? "end"}, [LAG] > ${s.window.minMs} ms at load1 < ${s.window.maxLoad}`,
    ...rows,
    `real stalls: ${s.realStalls}  (left out: ${s.sleepStalls} sleep, ${s.overLoadStalls} at load1 >= ${s.window.maxLoad}, ${s.lowCpuStalls} below the cpu share)`,
  ].join("\n");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string) => { const i = args.indexOf(name); if (i < 0) return null; const v = args[i + 1] ?? null; args.splice(i, 2); return v; };
  const since = flag("--since");
  const until = flag("--until");
  const maxLoad = Number(flag("--max-load") ?? 24);
  const minMs = Number(flag("--min-ms") ?? 1000);
  const minCpuShare = Number(flag("--min-cpu") ?? 0);
  const asJson = args.includes("--json");
  const files = args.filter((a) => a !== "--json");
  const text = files.length
    ? (await Promise.all(files.map((f) => Bun.file(f).text()))).join("\n")
    : await new Response(Bun.stdin.stream()).text();
  const summary = summarize(parseLagLog(text), { since, until, maxLoad, minMs, minCpuShare });
  console.log(asJson ? JSON.stringify(summary, null, 2) : render(summary));
}
