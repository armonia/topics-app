/**
 * The hourly memory reading of the live install (card 2a344f13).
 *
 * WHAT IS SUMMED: `phys_footprint` (the "Memory" column of Activity Monitor) of
 * four groups, the same metric `scripts/bench/ide-footprint.sh` sums for an IDE:
 *   - server: this process plus its own sidecars (ai-bridge, webrtc-bridge), not
 *     the agents they spawn: an agent's weight belongs to its card;
 *   - app: the desktop shell (`<Name>.app/Contents/MacOS/...` whose name starts with Topics);
 *   - webkit: every `com.apple.WebKit.*` process the shell is RESPONSIBLE for. WebKit
 *     helpers are children of launchd, so the parent chain cannot find them; the
 *     kernel's responsibility link can, and it never picks up Safari's helpers;
 *   - terminals: the pty-bridge sidecar and every shell below it.
 *
 * WHY HOURLY: the window grows over hours, not minutes (3 hours of the heap probe
 * on 07/12 took detached nodes from 0 to 11,537). One line an hour is enough to see
 * the slope, and one card over the threshold is enough to make someone look.
 *
 * ONE CARD: the card carries a fixed fingerprint. While one is open, a new reading
 * over the threshold REPLACES the single service note on it instead of opening a
 * second card or piling up a note an hour.
 *
 * Off on anything that is not macOS (no `phys_footprint` from the kernel), off with
 * no investigation board chosen in the self-check settings (no card, the line is
 * still written), off in the e2e server.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PsRow } from "../../scripts/lib/usage/fleet-summary";
import { procFootprintKB, resolveFleetRoots, responsiblePid, snapshot } from "../../scripts/lib/usage/fleet-usage";
import { getAppSettings } from "./app-settings";
import { topicsHome } from "../../scripts/lib/state/daemon-state";
import { parseSettings } from "./topics-check";
import type { Task, TaskService } from "./tasks";

export const MEMORY_WATCH_EVERY_MS = 60 * 60_000;
/**
 * Hourly log of 2026-12-12/13 (104 readings, card 1c829cfb): a healthy long-lived
 * session sits at 1.5-3.5 GB total (UI WebKit process grows ~150 MB/h until the
 * app restarts, server allocator keeps ~1 GB of reclaimable pages), so 1536 fired
 * on every normal day. 4096 held for three hourly readings is a real runaway.
 */
export const DEFAULT_MEMORY_WATCH_MB = 4096;
export const MEMORY_WATCH_FINGERPRINT = "memory-footprint:topics";
const MEMORY_WATCH_CREATOR = "cron:memory-footprint";
/** Shared prefix of the single service note, so each reading replaces the previous one. */
const NOTE_PREFIX = "Memoria di Topics:"; // allow-italian: board comment

export interface FootprintGroups { server: number[]; app: number[]; webkit: number[]; terminals: number[] }

export interface FootprintSample {
  at: string;
  totalMB: number;
  serverMB: number;
  appMB: number;
  webkitMB: number;
  terminalsMB: number;
  /** The heaviest WebKit process: the window that retains the page shows up here first. */
  webkitMaxMB: number;
  processes: number;
}

const SHELL_APP = /\/Topics[^/]*\.app\/Contents\/MacOS\//;
const WEBKIT = /com\.apple\.WebKit\./;

function descendants(rows: readonly PsRow[], root: number): number[] {
  const children = new Map<number, number[]>();
  for (const r of rows) children.set(r.ppid, [...(children.get(r.ppid) ?? []), r.pid]);
  const out: number[] = [];
  const stack = [root];
  const seen = new Set<number>();
  while (stack.length) {
    const pid = stack.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    out.push(pid);
    stack.push(...(children.get(pid) ?? []));
  }
  return out;
}

/** Which pids belong to which group. Pure: the rows and the responsibility link come in. */
export function classifyTopicsProcesses(
  rows: readonly PsRow[],
  roots: readonly { kind: string; pid: number }[],
  responsible: (pid: number) => number | null,
): FootprintGroups {
  const terminals = roots.filter((r) => r.kind === "pty-bridge").flatMap((r) => descendants(rows, r.pid));
  const server = roots.filter((r) => r.kind !== "pty-bridge").map((r) => r.pid);
  const app = rows.filter((r) => SHELL_APP.test(r.command) && !WEBKIT.test(r.command)).map((r) => r.pid);
  const appSet = new Set(app);
  const webkit = rows.filter((r) => WEBKIT.test(r.command) && appSet.has(responsible(r.pid) ?? -1)).map((r) => r.pid);
  return { server, app, webkit, terminals };
}

const mb = (kb: number): number => Math.round(kb / 1024);

export function sampleOf(groups: FootprintGroups, footprintKB: (pid: number) => number | null, at: Date): FootprintSample {
  const sum = (pids: number[]): number => pids.reduce((s, p) => s + (footprintKB(p) ?? 0), 0);
  const server = sum(groups.server);
  const app = sum(groups.app);
  const webkit = sum(groups.webkit);
  const terminals = sum(groups.terminals);
  const webkitMax = groups.webkit.reduce((m, p) => Math.max(m, footprintKB(p) ?? 0), 0);
  return {
    at: at.toISOString(),
    totalMB: mb(server + app + webkit + terminals),
    serverMB: mb(server), appMB: mb(app), webkitMB: mb(webkit), terminalsMB: mb(terminals),
    webkitMaxMB: mb(webkitMax),
    processes: groups.server.length + groups.app.length + groups.webkit.length + groups.terminals.length,
  };
}

/** The live reading; null where the kernel cannot give `phys_footprint`. */
export async function measureTopicsFootprint(now: Date = new Date()): Promise<FootprintSample | null> {
  if (process.platform !== "darwin") return null;
  const rows = await snapshot();
  const groups = classifyTopicsProcesses(rows, resolveFleetRoots(rows, process.pid), responsiblePid);
  return sampleOf(groups, procFootprintKB, now);
}

export function memoryWatchThresholdMB(env: NodeJS.ProcessEnv = process.env): number {
  const v = Number(env.TOPICS_MEMORY_WATCH_MB);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_MEMORY_WATCH_MB;
}

export function memoryWatchLogPath(home: string = topicsHome()): string {
  return join(home, "logs", "memory-footprint.jsonl");
}

export interface MemoryWatchDeps {
  measure: () => Promise<FootprintSample | null>;
  /** Appends one line to the hourly log. */
  append: (line: string) => void;
  svc: Pick<TaskService, "findOpenTwin" | "create" | "addComment">;
  /** Board of the investigation cards; null = no card, only the line. */
  boardId: () => string | null;
  thresholdMB: () => number;
  emit?: (task: Task) => void;
  /** Consecutive over-threshold readings seen so far; owned by the caller so it survives rounds. */
  streak?: { over: number };
}

/** Readings in a row above the threshold before a card opens: one hourly spike (a page opening, a GC lag) is not a leak. */
export const MEMORY_WATCH_SUSTAINED_ROUNDS = 3;

export type MemoryWatchOutcome = "skipped" | "below" | "off" | "created" | "updated";

function describe(s: FootprintSample, threshold: number): string {
  return `${NOTE_PREFIX} ${s.totalMB} MB alle ${s.at}, soglia ${threshold} MB. Server ${s.serverMB} MB, app ${s.appMB} MB, WebKit ${s.webkitMB} MB (il processo più pesante ${s.webkitMaxMB} MB), terminali ${s.terminalsMB} MB.`; // allow-italian: board comment
}

/** One hourly round: one line always, the single card only over the threshold. */
export async function runMemoryWatch(deps: MemoryWatchDeps): Promise<{ outcome: MemoryWatchOutcome; sample: FootprintSample | null }> {
  const sample = await deps.measure();
  if (!sample) return { outcome: "skipped", sample };
  const threshold = deps.thresholdMB();
  deps.append(`${JSON.stringify({ ...sample, thresholdMB: threshold })}\n`);
  if (sample.totalMB <= threshold) {
    if (deps.streak) deps.streak.over = 0;
    return { outcome: "below", sample };
  }
  if (deps.streak && ++deps.streak.over < MEMORY_WATCH_SUSTAINED_ROUNDS) return { outcome: "below", sample };
  const boardId = deps.boardId();
  if (!boardId) {
    // Board off: forget the run, so switching it on later needs a fresh sustained streak.
    if (deps.streak) deps.streak.over = 0;
    return { outcome: "off", sample };
  }
  const note = describe(sample, threshold);
  const open = deps.svc.findOpenTwin({ projectId: boardId, fingerprint: MEMORY_WATCH_FINGERPRINT });
  if (open) {
    deps.svc.addComment({ taskId: open.id, author: "system", kind: "service", quiet: true, projectId: boardId, content: note, replaces: NOTE_PREFIX });
    return { outcome: "updated", sample };
  }
  const card = deps.svc.create({
    projectId: boardId, status: "backlog", createdBy: MEMORY_WATCH_CREATOR, fingerprint: MEMORY_WATCH_FINGERPRINT,
    text: `Topics pesa ${sample.totalMB} MB, oltre la soglia di ${threshold} MB`, // allow-italian: board card title
    description: `${note}\n\nUna riga ogni ora in ~/.topics/logs/memory-footprint.jsonl. Soglia: TOPICS_MEMORY_WATCH_MB.`, // allow-italian: board card body
  });
  deps.emit?.(card);
  return { outcome: "created", sample };
}

/** Wires the round on the server: first reading ten minutes after boot, then every hour. */
export function startMemoryWatch(svc: MemoryWatchDeps["svc"], emit?: (task: Task) => void): void {
  const path = memoryWatchLogPath();
  const deps: MemoryWatchDeps = {
    measure: () => measureTopicsFootprint(),
    append: (line) => { mkdirSync(dirname(path), { recursive: true }); appendFileSync(path, line); },
    svc,
    boardId: () => parseSettings(getAppSettings().topicsCheck).investigation.boardId,
    thresholdMB: () => memoryWatchThresholdMB(),
    emit,
    streak: { over: 0 },
  };
  const tick = () => void runMemoryWatch(deps).catch((e) => console.warn("[memory-watch] round failed:", e instanceof Error ? e.message : e));
  setTimeout(() => {
    tick();
    setInterval(tick, MEMORY_WATCH_EVERY_MS).unref?.();
  }, 10 * 60_000).unref?.();
}
