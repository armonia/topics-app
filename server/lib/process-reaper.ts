/**
 * The opt-in process reaper: WHO may be signalled, as a pure function.
 *
 * Two rules, both off unless the person turns the reaper on in Settings:
 *
 * A. Leftovers. A process of this user, reparented to init/launchd (ppid 1),
 *    alive for hours, idle, whose working directory no longer exists. That is
 *    the shape of a dev server or a watcher left behind by a deleted git
 *    worktree or scratch folder: nobody can reach it, nobody will stop it.
 *
 * B. Swap emergency. When swap usage stays above a threshold for several
 *    consecutive passes, at most ONE dev-server-like process per pass (matched
 *    by a configurable pattern list) holding a huge footprint and no
 *    established TCP connection: a server nobody is talking to.
 *
 * Never a target, whatever the rules say: this server, its ancestors, every
 * process Topics tracks (agents, terminals, background commands) with all its
 * descendants, any process listening on a port Topics knows about, processes of
 * other users and system binaries. Unknown facts (cwd not readable, connection
 * count not readable) always resolve towards keeping the process.
 *
 * The runner that gathers the facts and sends the signals lives in
 * `server/services/process-reaper.ts`.
 */

export interface ProcessReaperSettings {
  /** Master switch. Off by default: with default settings nothing is ever killed. */
  enabled: boolean;
  /** Log what would be killed, signal nothing. */
  dryRun: boolean;
  leftoverMinAgeMinutes: number;
  /** A leftover above this CPU share is doing something: not idle. */
  leftoverMaxCpuPercent: number;
  swapPercent: number;
  footprintMb: number;
  /** Consecutive passes over `swapPercent` before rule B may act. */
  strikes: number;
  /** Case-insensitive regular expressions matched against the full command line. */
  devServerPatterns: string[];
}

export const DEFAULT_DEV_SERVER_PATTERNS: readonly string[] = [
  "(^|/)(node|bun|deno)(\\s|$)",
  "(^|/)(vite|next|next-server|nuxt|astro|webpack|webpack-dev-server|esbuild|turbo|nodemon|tsx|ts-node)(\\s|$)",
  "\\bpython[0-9.]*\\s.*-m\\s+http\\.server\\b",
  "(^|/)(uvicorn|gunicorn|flask)(\\s|$)",
  "\\bmanage\\.py\\s+runserver\\b",
];

export const DEFAULT_PROCESS_REAPER_SETTINGS: ProcessReaperSettings = {
  enabled: false,
  dryRun: false,
  leftoverMinAgeMinutes: 120,
  leftoverMaxCpuPercent: 1,
  swapPercent: 85,
  footprintMb: 6144,
  strikes: 3,
  devServerPatterns: [...DEFAULT_DEV_SERVER_PATTERNS],
};

/** Upper bound of leftovers signalled in one pass: a wrong rule cannot sweep the machine in one go. */
export const MAX_LEFTOVERS_PER_PASS = 10;

function boundedNumber(v: unknown, min: number, max: number, fallback: number): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, v));
}

function validPatterns(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  const out: string[] = [];
  for (const p of v) {
    if (typeof p !== "string" || p.trim() === "") continue;
    try {
      new RegExp(p, "i");
      out.push(p);
    } catch {
      // An invalid expression is dropped, never turned into a match-all.
    }
  }
  return out;
}

/**
 * The stored JSON (the `processReaper` app setting) read into settings. Any
 * field missing or malformed falls back to its default, and `enabled` is true
 * only when the stored value is literally `true`.
 */
export function parseProcessReaperSettings(raw: string | null | undefined): ProcessReaperSettings {
  const d = DEFAULT_PROCESS_REAPER_SETTINGS;
  let fields: Record<string, unknown> = {};
  if (raw && raw.trim() !== "") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) fields = parsed as Record<string, unknown>;
    } catch {
      fields = {};
    }
  }
  return {
    enabled: fields.enabled === true,
    dryRun: fields.dryRun === true,
    leftoverMinAgeMinutes: boundedNumber(fields.leftoverMinAgeMinutes, 30, 30 * 24 * 60, d.leftoverMinAgeMinutes),
    leftoverMaxCpuPercent: boundedNumber(fields.leftoverMaxCpuPercent, 0, 100, d.leftoverMaxCpuPercent),
    swapPercent: boundedNumber(fields.swapPercent, 50, 100, d.swapPercent),
    footprintMb: boundedNumber(fields.footprintMb, 512, 1024 * 1024, d.footprintMb),
    strikes: Math.round(boundedNumber(fields.strikes, 1, 20, d.strikes)),
    devServerPatterns: validPatterns(fields.devServerPatterns) ?? [...d.devServerPatterns],
  };
}

/** For the settings route: a JSON object is stored in its cleaned form, anything else is refused. */
export function normalizeProcessReaperSetting(raw: string): string | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  } catch {
    return null;
  }
  return JSON.stringify(parseProcessReaperSettings(raw));
}

export interface ProcRow {
  pid: number;
  ppid: number;
  uid: number;
  elapsedSec: number;
  cpuPercent: number;
  rssKb: number;
  command: string;
}

/** `ps` elapsed time, `[[dd-]hh:]mm:ss`, in seconds. */
export function parseElapsed(s: string): number | null {
  const m = s.trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return null;
  const [, d, h, mi, se] = m;
  return Number(d ?? 0) * 86400 + Number(h ?? 0) * 3600 + Number(mi) * 60 + Number(se);
}

/** The output of `ps -axo pid=,ppid=,uid=,etime=,pcpu=,rss=,command=`; malformed lines are skipped. */
export function parsePsRows(out: string): ProcRow[] {
  const rows: ProcRow[] = [];
  for (const line of out.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+([\d.,]+)\s+(\d+)\s+(.+)$/);
    if (!m) continue;
    const elapsedSec = parseElapsed(m[4]!);
    const cpuPercent = Number(m[5]!.replace(",", "."));
    if (elapsedSec === null || !Number.isFinite(cpuPercent)) continue;
    rows.push({
      pid: Number(m[1]), ppid: Number(m[2]), uid: Number(m[3]),
      elapsedSec, cpuPercent, rssKb: Number(m[6]), command: m[7]!,
    });
  }
  return rows;
}

const SYSTEM_PREFIXES = ["/System/", "/usr/libexec/", "/usr/sbin/", "/sbin/", "/Library/Apple/", "/usr/lib/systemd/", "/lib/systemd/"];

function isSystemCommand(command: string): boolean {
  return SYSTEM_PREFIXES.some((p) => command.startsWith(p));
}

export interface ReaperFacts {
  rows: readonly ProcRow[];
  ownPid: number;
  ownUid: number;
  /** Roots of every process Topics tracks: PTYs, agent CLIs, background commands. */
  trackedPids: readonly number[];
  /** Ports Topics knows about (its own server port at least). */
  protectedPorts: readonly number[];
  /** Listening sockets of the machine. */
  listeners: readonly { pid: number; port: number }[];
  settings: ProcessReaperSettings;
}

export interface ReapInput extends ReaperFacts {
  /** pid to "its cwd exists". A pid missing from the map is unknown, and kept. */
  cwdExists: ReadonlyMap<number, boolean>;
  /** pid to the count of established TCP connections. Missing = unknown = kept. */
  establishedTcp: ReadonlyMap<number, number>;
  /** Swap usage in percent, one per pass, oldest first. `null` = not measured. */
  swapSamples: readonly (number | null)[];
}

export type ReapReason = "leftover" | "swap-emergency";

export interface ReapTarget {
  pid: number;
  command: string;
  reason: ReapReason;
  detail: string;
}

/**
 * Every pid that must never be signalled: this server and its ancestors, the
 * tracked roots with all their descendants, and every process listening on a
 * protected port. Ports held by a protected process are protected in turn, so
 * a server a tracked agent started keeps its port shielded.
 */
export function protectedPids(f: Omit<ReaperFacts, "settings">): Set<number> {
  const children = new Map<number, number[]>();
  const parent = new Map<number, number>();
  for (const r of f.rows) {
    parent.set(r.pid, r.ppid);
    const list = children.get(r.ppid);
    if (list) list.push(r.pid);
    else children.set(r.ppid, [r.pid]);
  }
  const out = new Set<number>([0, 1, f.ownPid]);
  // Ancestors of the server: killing one would take the server down with it.
  let cursor = parent.get(f.ownPid);
  for (let guard = 0; cursor !== undefined && cursor > 1 && guard < 64; guard++) {
    out.add(cursor);
    cursor = parent.get(cursor);
  }
  const stack = [f.ownPid, ...f.trackedPids.filter((p) => Number.isSafeInteger(p) && p > 1)];
  const seen = new Set<number>();
  while (stack.length > 0) {
    const pid = stack.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    out.add(pid);
    for (const c of children.get(pid) ?? []) stack.push(c);
  }
  const ports = new Set<number>(f.protectedPorts);
  for (const l of f.listeners) if (out.has(l.pid)) ports.add(l.port);
  for (const l of f.listeners) if (ports.has(l.port)) out.add(l.pid);
  return out;
}

function eligible(r: ProcRow, f: ReaperFacts, shield: Set<number>): boolean {
  return Number.isSafeInteger(r.pid) && r.pid > 1 && r.uid === f.ownUid && r.uid !== 0
    && !shield.has(r.pid) && !isSystemCommand(r.command);
}

/** The processes that would be leftovers if their cwd turned out to be gone: the runner looks up only these. */
export function leftoverCandidates(f: ReaperFacts, shield = protectedPids(f)): ProcRow[] {
  const minAge = f.settings.leftoverMinAgeMinutes * 60;
  return f.rows.filter((r) =>
    eligible(r, f, shield) && r.ppid === 1 && r.elapsedSec >= minAge && r.cpuPercent <= f.settings.leftoverMaxCpuPercent);
}

/** True when the last `strikes` samples are all measured and all above the threshold. */
export function swapEmergency(samples: readonly (number | null)[], s: ProcessReaperSettings): boolean {
  if (samples.length < s.strikes) return false;
  return samples.slice(-s.strikes).every((v) => v !== null && v > s.swapPercent);
}

function compilePatterns(patterns: readonly string[]): RegExp[] {
  const out: RegExp[] = [];
  for (const p of patterns) {
    try { out.push(new RegExp(p, "i")); } catch { /* skipped, see validPatterns */ }
  }
  return out;
}

/** The heavy dev-server-like processes rule B may pick from, before the connection count is known. */
export function devServerCandidates(f: ReaperFacts, shield = protectedPids(f)): ProcRow[] {
  const patterns = compilePatterns(f.settings.devServerPatterns);
  const minKb = f.settings.footprintMb * 1024;
  return f.rows.filter((r) =>
    eligible(r, f, shield) && r.rssKb >= minKb && patterns.some((re) => re.test(r.command)));
}

/** The decision. Disabled settings answer an empty list whatever the facts. */
export function planProcessReap(input: ReapInput): ReapTarget[] {
  if (!input.settings.enabled) return [];
  const shield = protectedPids(input);
  const out: ReapTarget[] = [];
  const minutes = (sec: number) => Math.floor(sec / 60);

  for (const r of leftoverCandidates(input, shield)) {
    if (out.length >= MAX_LEFTOVERS_PER_PASS) break;
    if (input.cwdExists.get(r.pid) !== false) continue;
    out.push({
      pid: r.pid, command: r.command, reason: "leftover",
      detail: `orphaned for ${minutes(r.elapsedSec)} min, cpu ${r.cpuPercent}%, working directory gone`,
    });
  }

  if (swapEmergency(input.swapSamples, input.settings)) {
    const taken = new Set(out.map((t) => t.pid));
    const pick = devServerCandidates(input, shield)
      .filter((r) => !taken.has(r.pid) && input.establishedTcp.get(r.pid) === 0)
      .sort((a, b) => b.rssKb - a.rssKb)[0];
    if (pick) {
      const last = input.swapSamples[input.swapSamples.length - 1];
      out.push({
        pid: pick.pid, command: pick.command, reason: "swap-emergency",
        detail: `swap ${Math.round(last ?? 0)}% for ${input.settings.strikes} passes, rss ${Math.round(pick.rssKb / 1024)} MB, no established TCP connection`,
      });
    }
  }
  return out;
}
