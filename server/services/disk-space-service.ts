/**
 * Measures the entries of `lib/disk-space-entries.ts`, tells how much room is
 * left, and clears an entry when a person asks or has turned it on.
 *
 * NOTHING IS CLEARED UNTIL SOMEONE CHOOSES: with no saved choice every entry is
 * off. Only an entry that passes the one rule of `lib/disk-space-target.ts` can
 * go, and never while a process holds it or its tool is alive.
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
import { CLEAR_TIMEOUT_MS, homeDir, runTool, type Located, type RunTool, type SpaceEntry } from "../lib/disk-space-entries";
import { isHeld, isToolBusy, readMachineUse, type MachineUse } from "../lib/disk-space-use";
import { getPrimaryRole } from "../lib/primary-role";
import { readVolume } from "../lib/worktree-disk";

interface Measure {
  /** Null when the last reading failed or ran out of time: "not measured", never zero. */
  bytes: number | null;
  /** False only when the tool is not installed. One with no cache is here with zero, one that did not answer with no size. */
  present: boolean;
  shownOnly: SpaceEntry["shownOnly"] | null;
  measuredAt: string;
}

/** Why an entry was left alone, or `cleared`. */
type ClearResult =
  | "cleared"
  | "in-use"
  /** Who uses it could not be read: treated as in use. */
  | "use-unknown"
  /** The tool is installed and did not say where its cache is. */
  | "tool-silent"
  | "shown-only"
  /** Nothing to clear: no cache, or no tool. */
  | "not-here"
  | "command-failed";

/** One line per entry per round: what, how much it gave back, and why the rest stayed. */
interface ClearRecord {
  id: string;
  at: string;
  by: "person" | "auto";
  result: ClearResult;
  /** The weight before minus the weight after; null when either reading failed. */
  freedBytes: number | null;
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
  run?: RunTool;
  readUse?: () => Promise<MachineUse | null>;
}

const STALE_MS = 6 * 60 * 60 * 1000;
/** A tool too slow to answer, a cache in use: worth asking again soon, not at every tick. */
const RETRY_MS = 60 * 60 * 1000;
const TICK_MS = 2 * 60 * 1000;
const AUTO_EVERY_MS = 24 * 60 * 60 * 1000;
const LOG_KEPT = 200;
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
  const run = deps.run ?? runTool;
  const readUse = deps.readUse ?? readMachineUse;
  let measures: Record<string, Measure> = {};
  /** The ids a person turned on. An unreadable file means none. */
  let auto: string[] = [];
  let log: ClearRecord[] = [];
  try {
    const saved = JSON.parse(readFileSync(file, "utf8")) as { measures?: Record<string, Measure>; auto?: unknown; log?: unknown };
    if (saved.measures && typeof saved.measures === "object") measures = saved.measures;
    if (Array.isArray(saved.auto)) auto = saved.auto.filter((id): id is string => typeof id === "string");
    if (Array.isArray(saved.log)) log = saved.log as ClearRecord[];
  } catch { /* first run, or an unreadable file: everything is measured again and nothing is on */ }
  /** The reading under way. Everything that measures goes through it, so two never overlap. */
  let busy: Promise<unknown> | null = null;

  /** False when it could not be written. A full disk is when clearing matters most: a reading or a line lost must not stop it. */
  const save = (): boolean => {
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(`${file}.tmp`, JSON.stringify({ measures, auto, log }));
      renameSync(`${file}.tmp`, file);
      return true;
    } catch (e) {
      console.warn("[disk-space] state not saved:", e instanceof Error ? e.message : e);
      return false;
    }
  };
  const readAt = (e: SpaceEntry) => Date.parse(measures[e.id]?.measuredAt ?? "") || 0;
  const oldestFirst = () => [...deps.entries].sort((a, b) => readAt(a) - readAt(b));

  /** Where an entry is; a failure to look is the tool not answering. */
  async function locate(entry: SpaceEntry): Promise<Located> {
    try { return await entry.locate(); }
    catch (e) {
      console.warn(`[disk-space] ${entry.id} not located:`, e instanceof Error ? e.message : e);
      return "silent";
    }
  }

  async function measure(entry: SpaceEntry): Promise<Located> {
    const found = await locate(entry);
    let bytes: number | null = found === "silent" ? null : 0;
    let shownOnly = entry.shownOnly ?? null;
    if (typeof found !== "string") {
      if (found.paths.length === 0) bytes = null;
      if (!found.target) shownOnly ??= "not-recognized";
      for (const path of found.paths) {
        const size = await measureDir(path);
        bytes = size === null || bytes === null ? null : bytes + size;
      }
    }
    measures[entry.id] = { bytes, present: found !== "absent", shownOnly, measuredAt: new Date(now()).toISOString() };
    save();
    return found;
  }

  /** The last look before the command: the folder must still be the one just measured, and nobody may use it. */
  async function clearEntry(entry: SpaceEntry, measured: Located): Promise<ClearResult> {
    if (!entry.regenerates || !entry.command || entry.shownOnly) return "shown-only";
    const found = await locate(entry);
    if (found === "silent" || measured === "silent") return "tool-silent";
    if (typeof found === "string" || typeof measured === "string") return "not-here";
    const { target } = found;
    if (!target || target.dir !== measured.target?.dir) return "shown-only";
    const use = await readUse();
    if (!use) return "use-unknown";
    if (isToolBusy(entry.id, use) || isHeld(target.dir, use)) return "in-use";
    const { outcome } = await run(target.argv, { env: target.env, timeoutMs: CLEAR_TIMEOUT_MS, lowPriority: true });
    return outcome === "ok" ? "cleared" : "command-failed";
  }

  async function clear(entry: SpaceEntry, by: ClearRecord["by"]): Promise<void> {
    const measured = await measure(entry);
    const before = measures[entry.id]?.bytes ?? null;
    let result: ClearResult;
    try { result = await clearEntry(entry, measured); }
    catch (e) {
      console.warn(`[disk-space] ${entry.id} not cleared:`, e instanceof Error ? e.message : e);
      result = "command-failed";
    }
    // A command that failed halfway may have freed something: only an entry left alone skips the second reading.
    const touched = result === "cleared" || result === "command-failed";
    if (touched) await measure(entry);
    const after = measures[entry.id]?.bytes ?? null;
    const freedBytes = !touched ? 0 : before === null || after === null ? null : Math.max(0, before - after);
    log = [...log, { id: entry.id, at: new Date(now()).toISOString(), by, result, freedBytes }].slice(-LOG_KEPT);
    save();
    console.log(`[disk-space] ${entry.id}: ${result}, ${freedBytes === null ? "freed not measured" : `${(freedBytes / 1048576).toFixed(0)} MB freed`}`);
  }

  const canClear = (entry: SpaceEntry) =>
    entry.regenerates && entry.command !== null && !entry.shownOnly && !measures[entry.id]?.shownOnly;

  /** "Free now". `unknown` and `shown-only` start nothing; `busy` asks to try again. */
  function clearNow(id: string): "started" | "busy" | "unknown" | "shown-only" {
    const entry = deps.entries.find((e) => e.id === id);
    if (!entry) return "unknown";
    if (!canClear(entry)) return "shown-only";
    if (busy) return "busy";
    void exclusive(() => clear(entry, "person")).catch((e) => console.warn("[disk-space] clearing failed:", e instanceof Error ? e.message : e));
    return "started";
  }

  /**
   * The person's choice for one entry. Turning one on clears it within minutes, at the next tick, then once a
   * day. A choice that cannot be written is refused, and one turned off stays off until the restart anyway.
   */
  function setAuto(id: string, on: boolean): "saved" | "not-saved" | "unknown" | "shown-only" {
    const entry = deps.entries.find((e) => e.id === id);
    if (!entry) return "unknown";
    if (on && !canClear(entry)) return "shown-only";
    const others = auto.filter((x) => x !== id);
    auto = on ? [...others, id] : others;
    if (save()) return "saved";
    if (on) auto = others;
    return "not-saved";
  }

  /** The chosen entry cleared longest ago, when a day has passed. One left in use is asked again an hour later. */
  async function autoNext(): Promise<boolean> {
    if (busy) return false;
    const last = (id: string) => log.findLast((r) => r.id === id);
    const dueAt = (id: string) => {
      const r = last(id);
      if (!r) return 0;
      return Date.parse(r.at) + (["in-use", "use-unknown", "tool-silent"].includes(r.result) ? RETRY_MS : AUTO_EVERY_MS);
    };
    const next = deps.entries.filter((e) => auto.includes(e.id) && canClear(e) && dueAt(e.id) <= now())
      .sort((a, b) => dueAt(a.id) - dueAt(b.id))[0];
    if (!next) return false;
    await exclusive(() => clear(next, "auto"));
    return true;
  }

  function exclusive(work: () => Promise<unknown>): Promise<unknown> {
    const running = work().finally(() => { busy = null; });
    busy = running;
    return running;
  }

  /** One reading: the entry read longest ago, among those that are stale. One with no size is stale sooner. */
  async function measureNext(): Promise<void> {
    const next = oldestFirst().find((e) => now() - readAt(e) >= (measures[e.id]?.bytes === null ? RETRY_MS : STALE_MS));
    if (busy || !next) return;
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
      /** True while a reading or a clearing runs. */
      measuring: busy !== null,
      log: log.slice(-50).reverse(),
      // Only a tool that is not installed leaves the list: one just cleared keeps its switch, or it could not be turned off.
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
          auto: auto.includes(entry.id) && canClear(entry),
          lastClear: log.findLast((r) => r.id === entry.id) ?? null,
        };
      }),
    };
  }

  /** Boot: every couple of minutes one chosen entry that is due, or else one stale reading. Only the principal machine acts by itself. */
  function start(): void {
    setInterval(() => {
      if (getPrimaryRole()?.isPrimary() === false) return;
      void autoNext().then((cleared) => (cleared ? undefined : measureNext())).catch((e) => console.warn("[disk-space] reading failed:", e instanceof Error ? e.message : e));
    }, TICK_MS).unref?.();
  }

  return { state, measureNext, measureAll, clearNow, setAuto, autoNext, start };
}

export type DiskSpaceService = ReturnType<typeof createDiskSpaceService>;
