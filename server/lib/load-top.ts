/**
 * WHO IS BURNING THE MACHINE when its load average is high.
 *
 * A `[LAG]` line says the loop stopped and the load was N, not which processes
 * made it N. On 2026-12-21 the load1 went from 13 to 484 and fell to 7 only
 * when the server restarted (it kills its children): nobody had photographed
 * the process table. When a stall line carries a load1 above the threshold the
 * server writes ONE `[LOAD-TOP]` line with the top groups of processes, at most
 * one every 5 minutes, from one async `ps` that never holds the loop.
 */
import { listSessionCliPids } from "../providers/session-pids";

export const LOAD_TOP_THRESHOLD = 24;
export const LOAD_TOP_INTERVAL_MS = 5 * 60_000;
const LOAD_TOP_GROUPS = 10;
/** The snapshot is a diagnostic: a `ps` that does not answer in this time is dropped, not awaited. */
const PS_DEADLINE_MS = 5_000;

export interface PsRow { pid: number; ppid: number; cpu: number; command: string }

export function parsePs(text: string): PsRow[] {
  const rows: PsRow[] = [];
  for (const line of text.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+([\d.]+)\s+(.+)$/);
    if (m) rows.push({ pid: +m[1]!, ppid: +m[2]!, cpu: Number(m[3]), command: m[4]! });
  }
  return rows;
}

/** `/usr/bin/git status` -> `git`: the base name of the executable, arguments dropped. */
function baseCommand(command: string): string {
  const program = command.split(" ")[0] ?? command;
  return program.split("/").pop() || program;
}

export interface LoadTopGroup { command: string; count: number; cpu: number; owner: string }

/** Groups by command and owner (the session whose CLI is an ancestor, `server`, or `other`), top by CPU then count. */
export function topGroups(
  rows: PsRow[],
  serverPid: number,
  sessions: { sessionKey: string; pid: number }[],
  limit = LOAD_TOP_GROUPS,
): LoadTopGroup[] {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const sessionOf = new Map(sessions.map((s) => [s.pid, s.sessionKey]));
  const ownerOf = (row: PsRow): string => {
    let cur: PsRow | undefined = row;
    for (let hops = 0; cur && hops < 64; hops++) {
      const s = sessionOf.get(cur.pid);
      if (s) return `session:${s}`;
      if (cur.pid === serverPid) return "server";
      cur = byPid.get(cur.ppid);
    }
    return "other";
  };
  const groups = new Map<string, LoadTopGroup>();
  for (const r of rows) {
    const command = baseCommand(r.command);
    const owner = ownerOf(r);
    const key = `${owner}\u0000${command}`;
    const g = groups.get(key) ?? { command, count: 0, cpu: 0, owner };
    g.count++;
    g.cpu += r.cpu;
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => b.cpu - a.cpu || b.count - a.count).slice(0, limit);
}

export function loadTopLine(now: Date, load1: number, groups: LoadTopGroup[]): string {
  const body = groups.map((g) => `${g.command} x${g.count}:${g.cpu.toFixed(0)}%:${g.owner}`).join(" ");
  return `${now.toISOString()} [LOAD-TOP] load1=${load1.toFixed(2)} ${body}`;
}

/** One `ps`, async, with its own deadline: on timeout only that child is killed (one signal, no group walk). */
export async function readPsTable(): Promise<string> {
  const proc = Bun.spawn(["ps", "-axo", "pid=,ppid=,pcpu=,command="], { stdout: "pipe", stderr: "ignore", stdin: "ignore", timeout: PS_DEADLINE_MS, killSignal: "SIGKILL" });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<string>((resolve) => {
    timer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch { /* gone */ } resolve(""); }, PS_DEADLINE_MS);
  });
  try {
    return await Promise.race([new Response(proc.stdout).text(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Returns the function the sampler calls on every stall line: it logs at most once per interval. */
export function createLoadTopReporter(deps: {
  log: (line: string) => void;
  readPs?: () => Promise<string>;
  now?: () => number;
  serverPid?: number;
  sessions?: () => { sessionKey: string; pid: number }[];
  threshold?: number;
  intervalMs?: number;
}): (load1: number) => void {
  const now = deps.now ?? Date.now;
  const readPs = deps.readPs ?? readPsTable;
  const threshold = deps.threshold ?? LOAD_TOP_THRESHOLD;
  const intervalMs = deps.intervalMs ?? LOAD_TOP_INTERVAL_MS;
  let lastAt = -Infinity;
  let running = false;
  return (load1) => {
    if (!(load1 > threshold) || running) return;
    const at = now();
    if (at - lastAt < intervalMs) return;
    lastAt = at;
    running = true;
    void readPs()
      .then((text) => {
        const groups = topGroups(parsePs(text), deps.serverPid ?? process.pid, (deps.sessions ?? listSessionCliPids)());
        if (groups.length) deps.log(loadTopLine(new Date(at), load1, groups));
      })
      .catch(() => {})
      .finally(() => { running = false; });
  };
}
