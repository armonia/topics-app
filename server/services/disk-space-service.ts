/**
 * Measures the entries of `lib/disk-space-entries.ts`, tells how much room is
 * left, and clears an entry when a person asks or has turned it on.
 *
 * NOTHING IS CLEARED UNTIL SOMEONE CHOOSES: with no saved choice every entry is
 * off. Only an entry that regenerates and has a command of its tool can go, and
 * never while a process holds it or the tool is filling it.
 *
 * One entry at a time, at the lowest priority, in a child process: a cache can
 * hold a million files, and walking it inside the server would stop every
 * stream. Each size is saved as soon as it is read and the next tick takes the
 * one read longest ago, so a restart or a slow entry never sends the round back
 * to the start.
 */
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnBounded } from "../lib/bounded-spawn";
import { CLEAR_TIMEOUT_MS, homeDir, runTool, type RunTool, type SpaceEntry } from "../lib/disk-space-entries";
import { isFilling, isHeld, readMachineUse, type MachineUse } from "../lib/disk-space-use";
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

/** Why an entry was left alone, or `cleared`. */
type ClearResult =
  | "cleared"
  /** Pieces in use stayed, the rest went. */
  | "cleared-in-part"
  | "in-use"
  /** Who uses it could not be read: treated as in use. */
  | "use-unknown"
  | "shown-only"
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
  keptInUse: number;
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

  const save = () => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify({ measures, auto, log }));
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

  /** The tool's own command. bun answers only inside a project, so it gets an empty one. */
  async function runCommand(entry: SpaceEntry): Promise<boolean> {
    const cwd = mkdtempSync(join(tmpdir(), "topics-space-"));
    try {
      writeFileSync(join(cwd, "package.json"), "{}");
      return (await run([...entry.command!], { cwd, timeoutMs: CLEAR_TIMEOUT_MS })).ok;
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }

  async function clearEntry(entry: SpaceEntry): Promise<{ result: ClearResult; keptInUse: number }> {
    const left = (result: ClearResult) => ({ result, keptInUse: 0 });
    if (!entry.regenerates || !entry.command || entry.shownOnly) return left("shown-only");
    const paths = await entry.locate();
    if (paths.length === 0) return left("not-here");
    if (entry.blockedHere?.(paths)) return left("shown-only");
    // Read here and not at the start of the round: measuring took minutes.
    const use = await readUse();
    if (!use) return left("use-unknown");
    if (isFilling(entry.id, use)) return left("in-use");
    if (entry.clearPieces) {
      const { ok, keptInUse } = await entry.clearPieces(paths, (dir) => isHeld(dir, use));
      return { result: !ok ? "command-failed" : keptInUse > 0 ? "cleared-in-part" : "cleared", keptInUse };
    }
    if (paths.some((dir) => isHeld(dir, use))) return left("in-use");
    return left(await runCommand(entry) ? "cleared" : "command-failed");
  }

  async function clear(entry: SpaceEntry, by: ClearRecord["by"]): Promise<void> {
    await measure(entry);
    const before = measures[entry.id]?.bytes ?? null;
    let outcome: { result: ClearResult; keptInUse: number };
    try { outcome = await clearEntry(entry); }
    catch (e) {
      console.warn(`[disk-space] ${entry.id} not cleared:`, e instanceof Error ? e.message : e);
      outcome = { result: "command-failed", keptInUse: 0 };
    }
    // A command that failed halfway may have freed something: only an entry left alone skips the second reading.
    const touched = ["cleared", "cleared-in-part", "command-failed"].includes(outcome.result);
    if (touched) await measure(entry);
    const after = measures[entry.id]?.bytes ?? null;
    const freedBytes = !touched ? 0 : before === null || after === null ? null : Math.max(0, before - after);
    log = [...log, { id: entry.id, at: new Date(now()).toISOString(), by, ...outcome, freedBytes }].slice(-LOG_KEPT);
    save();
    console.log(`[disk-space] ${entry.id}: ${outcome.result}, ${freedBytes === null ? "freed not measured" : `${(freedBytes / 1048576).toFixed(0)} MB freed`}${outcome.keptInUse ? `, ${outcome.keptInUse} kept in use` : ""}`);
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

  /** The person's choice for one entry. Turning one on clears nothing by itself: the next daily round does. */
  function setAuto(id: string, on: boolean): "saved" | "unknown" | "shown-only" {
    const entry = deps.entries.find((e) => e.id === id);
    if (!entry) return "unknown";
    if (on && !canClear(entry)) return "shown-only";
    auto = on ? [...new Set([...auto, id])] : auto.filter((x) => x !== id);
    save();
    return "saved";
  }

  /** The chosen entry cleared longest ago, when a day has passed. One left in use is asked again an hour later. */
  async function autoNext(): Promise<boolean> {
    if (busy) return false;
    const last = (id: string) => log.findLast((r) => r.id === id);
    const dueAt = (id: string) => {
      const r = last(id);
      if (!r) return 0;
      return Date.parse(r.at) + (r.result === "in-use" || r.result === "use-unknown" ? 60 * 60 * 1000 : AUTO_EVERY_MS);
    };
    const next = deps.entries.filter((e) => auto.includes(e.id) && canClear(e) && dueAt(e.id) <= now())
      .sort((a, b) => dueAt(a.id) - dueAt(b.id))[0];
    if (!next) return false;
    await exclusive(() => clear(next, "auto"));
    return true;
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
      /** True while a reading or a clearing runs. */
      measuring: busy !== null,
      log: log.slice(-50).reverse(),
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
