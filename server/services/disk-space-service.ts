/**
 * Measures the entries of `lib/disk-space-entries.ts` and tells how much room
 * is left. It removes nothing.
 *
 * One entry at a time, at the lowest priority, in a child process: a cache can
 * hold a million files, and walking it inside the server would stop every
 * stream. Each size is saved as soon as it is read and the next tick takes the
 * one read longest ago, so a restart or a slow entry never sends the round back
 * to the start.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnBounded } from "../lib/bounded-spawn";
import { homeDir, type SpaceEntry } from "../lib/disk-space-entries";
import { getPrimaryRole } from "../lib/primary-role";
import { readVolume } from "../lib/worktree-disk";

interface Measure {
  /** Null when the last reading failed or ran out of time: "not measured", never zero. */
  bytes: number | null;
  /** False when the tool is not installed or its cache does not exist. */
  present: boolean;
  shownOnly: SpaceEntry["shownOnly"] | null;
  measuredAt: string;
}

interface DiskSpaceDeps {
  /** Where the readings are kept. */
  dataDir: string;
  entries: readonly SpaceEntry[];
  /** Below this many GB the disk is called low: the same floor that stops new worktrees. */
  lowBelowGb: () => number;
  measureDir?: (path: string) => Promise<number | null>;
  volume?: () => { freeGb: number; pct: number | null } | null;
  now?: () => number;
}

const STALE_MS = 6 * 60 * 60 * 1000;
const TICK_MS = 2 * 60 * 1000;
const MEASURE_TIMEOUT_MS = 5 * 60 * 1000;

/** Bytes on disk under `path`, or null when they cannot be read. `-x` stays on the volume. */
export async function diskUsage(path: string): Promise<number | null> {
  if (process.platform === "win32") return null;
  try {
    const child = spawnBounded(["nice", "-n", "19", "du", "-skx", path], { timeoutMs: MEASURE_TIMEOUT_MS });
    const out = await new Response(child.stdout).text();
    await child.exited;
    // `du` exits 1 over one unreadable subfolder and still prints the total; a killed one prints none.
    const kb = /^(\d+)\s/.exec(out.trim().split("\n").at(-1) ?? "")?.[1];
    return child.timedOut || kb === undefined ? null : Number(kb) * 1024;
  } catch {
    return null;
  }
}

export function createDiskSpaceService(deps: DiskSpaceDeps) {
  const { dataDir } = deps;
  const file = join(dataDir, "disk-space.json");
  const now = deps.now ?? Date.now;
  const measureDir = deps.measureDir ?? diskUsage;
  const volume = deps.volume ?? (() => readVolume(homeDir()));
  let measures: Record<string, Measure> = {};
  try {
    const saved = JSON.parse(readFileSync(file, "utf8")) as { measures?: Record<string, Measure> };
    if (saved.measures && typeof saved.measures === "object") measures = saved.measures;
  } catch { /* first run, or an unreadable file: everything is measured again */ }
  /** The reading under way. Everything that measures goes through it, so two never overlap. */
  let busy: Promise<unknown> | null = null;

  const save = () => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify({ measures }));
    renameSync(`${file}.tmp`, file);
  };
  const readAt = (e: SpaceEntry) => Date.parse(measures[e.id]?.measuredAt ?? "") || 0;
  const oldestFirst = () => [...deps.entries].sort((a, b) => readAt(a) - readAt(b));

  async function measure(entry: SpaceEntry): Promise<void> {
    let bytes: number | null = 0;
    let present = true;
    let shownOnly = entry.shownOnly ?? null;
    try {
      const paths = await entry.locate();
      present = paths.length > 0;
      shownOnly ??= entry.blockedHere?.(paths) ?? null;
      for (const path of paths) {
        const size = await measureDir(path);
        bytes = size === null || bytes === null ? null : bytes + size;
      }
    } catch (e) {
      console.warn(`[disk-space] ${entry.id} not measured:`, e instanceof Error ? e.message : e);
      bytes = null;
    }
    measures[entry.id] = { bytes, present, shownOnly, measuredAt: new Date(now()).toISOString() };
    save();
  }

  function exclusive(work: () => Promise<void>): Promise<void> {
    const running = work().finally(() => { busy = null; });
    busy = running;
    return running;
  }

  /** One reading: the entry read longest ago, when it is stale. */
  async function measureNext(): Promise<void> {
    const next = oldestFirst()[0];
    if (busy || !next || now() - readAt(next) < STALE_MS) return;
    await exclusive(() => measure(next));
  }

  /** Every entry, one after the other, asked by a person. Asked again while it runs, it does not start twice. */
  async function measureAll(): Promise<void> {
    if (busy) return;
    await exclusive(async () => { for (const entry of oldestFirst()) await measure(entry); });
  }

  function state() {
    const disk = volume();
    const lowBelowGb = deps.lowBelowGb();
    return {
      volume: disk && { freeBytes: Math.round(disk.freeGb * 1e9), usedPercent: disk.pct },
      lowBelowBytes: lowBelowGb * 1e9,
      low: disk !== null && disk.freeGb < lowBelowGb,
      measuring: busy !== null,
      // A tool that is not here has nothing to show; one not read yet is listed as not measured.
      entries: deps.entries.filter((entry) => measures[entry.id]?.present !== false).map((entry) => {
        const m = measures[entry.id];
        const shownOnly = entry.shownOnly ?? m?.shownOnly ?? null;
        return {
          id: entry.id,
          label: entry.label,
          kind: entry.kind,
          effect: entry.effect,
          regenerates: entry.regenerates,
          command: shownOnly ? null : entry.command?.join(" ") ?? null,
          shownOnly,
          managedBy: entry.managedBy ?? null,
          bytes: m?.bytes ?? null,
          measuredAt: m?.measuredAt ?? null,
        };
      }),
    };
  }

  /** Boot: one stale entry every couple of minutes. Only the principal machine measures by itself. */
  function start(): void {
    setInterval(() => {
      if (getPrimaryRole()?.isPrimary() === false) return;
      void measureNext().catch((e) => console.warn("[disk-space] reading failed:", e instanceof Error ? e.message : e));
    }, TICK_MS).unref?.();
  }

  return { state, measureNext, measureAll, start };
}

export type DiskSpaceService = ReturnType<typeof createDiskSpaceService>;
