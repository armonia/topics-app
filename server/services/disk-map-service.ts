/**
 * THE MAP OF EACH DISK OF THIS MACHINE: which use takes its space, down to the
 * folder, what grew and who wrote it.
 *
 * A round weighs the folders of `lib/disk-map-catalog.ts` one after the other,
 * in one scan session, so shared data is counted once across them. Each result is
 * saved as soon as it is read, and `state()` only reads what is saved: it never
 * waits for a folder. What no folder explains is `unmeasuredBytes`.
 *
 * A round is heavy on a disk of millions of files. It starts by itself at most
 * once a day, reads in short slices with a breath between them, waits while the
 * computer is hot and can be stopped between two slices.
 *
 * A round walks in a process of its own (`lib/disk-round-process.ts`): a disk
 * has millions of folders and this server keeps none of them, only the trees it
 * shows. Where the system says what changed (FSEvents, Windows), a round reads
 * only those folders; a whole round is taken again now and then. Elsewhere every
 * round reads everything.
 *
 * Measuring removes nothing. Clearing stays with `disk-space-service.ts`.
 */
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import type { DiskFolder, DiskGrowth, DiskMap, DiskVolume, DiskWriter } from "../../shared/disk-map";
import { isWithin, type CatalogRoot } from "../lib/disk-map-catalog";
import { processScanner } from "../lib/disk-round-process";
import type { NewScanSession, ScanSession, ScannedNode } from "../lib/disk-scanner";
import { readVolumes, type VolumeNow } from "../lib/disk-volumes";

interface DiskMapDeps {
  dataDir: string;
  /** The folders to weigh, asked again at every round. */
  roots: () => CatalogRoot[];
  /** What no walk may enter: see `catalogClosed`. */
  closed?: () => string[];
  /** What no walk enters and nothing reports: see `catalogSkipped`. */
  skipped?: () => string[];
  /** True while the computer is too hot for a round. */
  hot?: () => boolean;
  sleep?: (ms: number) => Promise<void>;
  writerOf?: (path: string) => DiskWriter | null;
  /** Null: no scanner on this machine. */
  scanner?: NewScanSession | null;
  volumes?: () => VolumeNow[] | Promise<VolumeNow[]>;
  /** Whether to follow changes between rounds. Not on Linux, where each folder takes one of the system's few watches. */
  watch?: boolean;
  now?: () => number;
}

interface SavedRoot { use: string; folder: DiskFolder }
interface Sample { at: number; bytes: number }
interface VolumeSample { at: number; used: number; sum: number }

interface Saved {
  roots: Record<string, SavedRoot>;
  folders: Record<string, Sample[]>;
  volumes: Record<string, VolumeSample[]>;
  growth: DiskGrowth[];
  /** The last reading of the disks: what `state()` answers with when a new one is slow. */
  disks: VolumeNow[];
  /** When the last round began, by itself or asked: the next one is a day later. */
  startedAt: string | null;
  measuredAt: string | null;
}

/** How long a walk reads before it looks again at whether to go on, and how long it rests then. */
const SLICE_MS = 2_000;
const BREATH_MS = 500;
const HOT_WAIT_MS = 30_000;
/** How long `state()` waits for a fresh reading of the disks before it answers with the last one. */
const DISKS_WAIT_MS = 100;
/** Events say which folders changed, not all they changed elsewhere (a clone, a second hard link). */
const WHOLE_EVERY_MS = 7 * 24 * 60 * 60 * 1000;
/** Readings closer than this replace each other, so a day of history stays small. */
const SAMPLE_EVERY_MS = 3 * 60 * 60 * 1000;
const TICK_MS = 2 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** Levels of folders kept under each root, and how many per folder. */
const DEPTH = 2;
const TOP = 20;
/** Smaller changes are the everyday noise of a disk. */
const GROWTH_FLOOR_BYTES = 100 * 1e6;
const GROWTH_SHOWN = 15;

function toFolder(path: string, node: ScannedNode, measuredAt: string): DiskFolder {
  // Refused and nothing seen: a protected folder reads as empty. That is not zero.
  const blind = node.unreadable > 0 && node.files === 0;
  return {
    path,
    name: node.name,
    bytes: blind ? null : node.bytes,
    reclaimBytes: blind ? null : node.reclaim,
    unreadable: node.unreadable,
    measuredAt,
    children: node.children.filter((c) => c.bytes > 0 || c.unreadable > 0).map((c) => toFolder(join(path, c.name), c, measuredAt)),
    ...(node.restBytes ? { rest: { count: node.restCount ?? 0, bytes: node.restBytes } } : {}),
  };
}

/** Every folder of a tree, parents before children. */
function walk(folder: DiskFolder, visit: (f: DiskFolder) => void): void {
  visit(folder);
  for (const child of folder.children) walk(child, visit);
}

/** The reading to compare with: the newest one a day old or more, else the oldest there is. */
function baseline<T extends { at: number }>(samples: readonly T[], now: number): T | null {
  if (samples.length < 2) return null;
  return samples.findLast((s) => s.at <= now - DAY_MS) ?? samples[0]!;
}

/** The last day of readings, and the one just before it to compare with; the newest is always `next`. */
function record<T extends { at: number }>(before: readonly T[], next: T): T[] {
  const now = next.at;
  const close = before.length >= 2 && now - before.at(-2)!.at < SAMPLE_EVERY_MS;
  const samples = [...(close ? before.slice(0, -1) : before), next];
  const first = samples.findLastIndex((s) => s.at <= now - DAY_MS);
  return first > 0 ? samples.slice(first) : samples;
}

function bornAfter(path: string, at: number): boolean {
  try {
    const born = statSync(path).birthtimeMs;
    return born > 0 && born > at;
  } catch { return false; }
}

export function createDiskMapService(deps: DiskMapDeps) {
  const { dataDir } = deps;
  const file = join(dataDir, "disk-map.json");
  const now = deps.now ?? Date.now;
  const volumes = deps.volumes ?? readVolumes;
  const scanner = deps.scanner === undefined ? processScanner(join(dataDir, "disk-scan")) : deps.scanner;
  const hot = deps.hot ?? (() => false);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((done) => { setTimeout(done, ms).unref?.(); }));
  let saved: Saved = { roots: {}, folders: {}, volumes: {}, growth: [], disks: [], startedAt: null, measuredAt: null };
  try {
    const read = JSON.parse(readFileSync(file, "utf8")) as Partial<Saved>;
    saved = {
      roots: read.roots ?? {}, folders: read.folders ?? {}, volumes: read.volumes ?? {}, growth: read.growth ?? [],
      disks: read.disks ?? [], startedAt: read.startedAt ?? null, measuredAt: read.measuredAt ?? null,
    };
  } catch { /* first run, or an unreadable file: everything is measured again */ }
  let busy = false;
  let paused = false;
  let stopping = false;
  /** Ends a wait at once when the round is stopped. */
  let wake = () => {};
  let reading: Promise<void> | null = null;
  const follow = deps.watch ?? process.platform !== "linux";
  // Changes are followed only while the server runs: after a restart the first round is a whole one.
  let session: ScanSession | null = null;
  let wholeAt: number | null = null;

  function save(): void {
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(`${file}.tmp`, JSON.stringify(saved));
      renameSync(`${file}.tmp`, file);
    } catch (e) {
      console.warn("[disk-map] state not saved:", e instanceof Error ? e.message : e);
    }
  }

  /** Never two readings of the disks at once. */
  function readDisks(): Promise<void> {
    reading ??= Promise.resolve(volumes())
      .then((disks) => { saved.disks = disks; })
      .catch((e) => console.warn("[disk-map] disks not read:", e instanceof Error ? e.message : e))
      .finally(() => { reading = null; });
    return reading;
  }

  /** The disk of a path: the one with the longest of its mounts that contains it. */
  function mountOf(path: string): string | undefined {
    const mounts = saved.disks.flatMap((d) => [d.mount, ...(d.also ?? [])].map((at) => ({ at, disk: d.mount })));
    return mounts.filter((m) => isWithin(m.at, path)).sort((a, b) => b.at.length - a.at.length)[0]?.disk;
  }

  /** The roots measured on each disk, added up. */
  function sums(): Map<string, number> {
    const out = new Map<string, number>();
    for (const [path, root] of Object.entries(saved.roots)) {
      const mount = mountOf(path);
      if (mount) out.set(mount, (out.get(mount) ?? 0) + (root.folder.bytes ?? 0));
    }
    return out;
  }

  /** What one finished round adds to the history. */
  async function remember(at: number): Promise<void> {
    const folders: Record<string, Sample[]> = {};
    for (const root of Object.values(saved.roots)) {
      walk(root.folder, (f) => {
        if (f.bytes !== null) folders[f.path] = record(saved.folders[f.path] ?? [], { at, bytes: f.bytes });
      });
    }
    saved.folders = folders;
    await readDisks();
    const total = sums();
    for (const disk of saved.disks) {
      saved.volumes[disk.mount] = record(saved.volumes[disk.mount] ?? [], { at, used: disk.usedBytes, sum: total.get(disk.mount) ?? 0 });
    }
    saved.growth = growth();
  }

  /** Between two pieces of a round: waits while the computer is hot. False when the round was stopped. */
  async function goOn(): Promise<boolean> {
    const rest = (ms: number) => Promise.race([sleep(ms), new Promise<void>((done) => { wake = done; })]);
    if (!stopping) await rest(BREATH_MS);
    while (!stopping && hot()) {
      paused = true;
      await rest(HOT_WAIT_MS);
    }
    paused = false;
    return !stopping;
  }

  /** Every folder, one at a time. Asked again while it runs, it does not start twice. */
  async function measure(): Promise<void> {
    if (busy || !scanner) return;
    busy = true;
    stopping = false;
    let completed = false;
    try {
      saved.startedAt = new Date(now()).toISOString();
      save();
      await readDisks();
      session ??= scanner();
      const roots = deps.roots();
      // A folder that left the catalog must stop counting before its space is charged elsewhere.
      saved.roots = Object.fromEntries(Object.entries(saved.roots).filter(([path]) => roots.some((r) => r.path === path)));
      const closed = deps.closed?.() ?? [];
      const isShut = (path: string) => closed.some((c) => !c.startsWith("*") && isWithin(c, path));
      const skipped = deps.skipped?.() ?? [];
      // Watched before anything is read, so what changes meanwhile is in the next round.
      const watched = follow ? session.watch(roots.map((r) => r.path).filter((p) => !isShut(p))) : 0;
      const whole = !watched || wholeAt === null || now() - wholeAt >= WHOLE_EVERY_MS;
      if (whole) session.forget();
      session.beginRound();
      for (const root of roots) {
        // A stopped round keeps what it saved, and is not a whole measure.
        if (!(await goOn())) return;
        const nested = [...roots.map((r) => r.path), ...skipped].filter((p) => p !== root.path && isWithin(root.path, p));
        if (!isShut(root.path)) {
          while (!(await session.read(root.path, nested, closed, DEPTH, TOP, SLICE_MS))) {
            if (!(await goOn())) return;
          }
        }
        const node = isShut(root.path) ? null : await session.scan(root.path, nested, closed, DEPTH, TOP);
        const measuredAt = new Date(now()).toISOString();
        const folder: DiskFolder = node
          ? { ...toFolder(root.path, node, measuredAt), name: root.path }
          : { path: root.path, name: root.path, bytes: null, reclaimBytes: null, unreadable: 1, measuredAt, children: [] };
        saved.roots[root.path] = { use: root.use, folder };
        save();
      }
      if (whole) wholeAt = now();
      saved.measuredAt = new Date(now()).toISOString();
      await remember(now());
      save();
      completed = true;
    } finally {
      session?.end?.(completed);
      busy = false;
      paused = false;
    }
  }

  /** Ends the round under way at the next piece. */
  function stop(): void {
    if (!busy) return;
    stopping = true;
    wake();
  }

  /**
   * The folders that grew, the deepest first: a parent is listed only for the
   * growth its listed children do not explain.
   */
  function growth(): DiskGrowth[] {
    const at = now();
    const found: Array<{ folder: DiskFolder; use: string; delta: number; since: number }> = [];
    for (const root of Object.values(saved.roots)) {
      walk(root.folder, (folder) => {
        const samples = saved.folders[folder.path];
        const rootSamples = saved.folders[root.folder.path];
        if (folder.bytes === null || !samples?.length) return;
        let base = baseline(samples, at);
        if (!base) {
          // Seen once: it grew from nothing only when the folder itself is newer than the reading to compare with.
          const older = rootSamples && baseline(rootSamples, at);
          if (!older || !bornAfter(folder.path, older.at)) return;
          base = { at: older.at, bytes: 0 };
        }
        found.push({ folder, use: root.use, delta: folder.bytes - base.bytes, since: at - base.at });
      });
    }
    const listed: DiskGrowth[] = [];
    for (const g of found.sort((a, b) => b.folder.path.length - a.folder.path.length)) {
      const explained = listed.filter((l) => l.path.startsWith(g.folder.path + sep)).reduce((sum, l) => sum + l.bytes, 0);
      const bytes = g.delta - explained;
      if (bytes < GROWTH_FLOOR_BYTES) continue;
      listed.push({ path: g.folder.path, use: g.use, bytes, sinceHours: Math.round(g.since / HOUR_MS), writer: deps.writerOf?.(g.folder.path) ?? null });
    }
    return listed.sort((a, b) => b.bytes - a.bytes).slice(0, GROWTH_SHOWN);
  }

  async function state(): Promise<DiskMap> {
    const fresh = readDisks();
    await (saved.disks.length ? Promise.race([fresh, new Promise((done) => setTimeout(done, DISKS_WAIT_MS))]) : fresh);
    const total = sums();
    const out: DiskVolume[] = saved.disks.map(({ also: _, ...disk }) => {
      const uses = new Map<string, DiskFolder[]>();
      for (const [path, root] of Object.entries(saved.roots)) {
        if (mountOf(path) !== disk.mount) continue;
        uses.set(root.use, [...(uses.get(root.use) ?? []), root.folder]);
      }
      const sum = total.get(disk.mount) ?? 0;
      const samples = saved.volumes[disk.mount] ?? [];
      const last = samples.at(-1);
      const base = baseline(samples, now());
      return {
        ...disk,
        uses: [...uses].map(([use, folders]) => ({
          use,
          // Nothing read is not zero.
          bytes: folders.every((f) => f.bytes === null) ? null : folders.reduce((s, f) => s + (f.bytes ?? 0), 0),
          partial: folders.some((f) => f.bytes === null || f.unreadable > 0),
          folders: folders.sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1)),
        })).sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1)),
        unmeasuredBytes: Math.max(0, disk.usedBytes - sum),
        overcountBytes: Math.max(0, sum - disk.usedBytes),
        grownBytes: base && last ? last.used - base.used : null,
        unmeasuredGrownBytes: base && last ? (last.used - last.sum) - (base.used - base.sum) : null,
        sinceHours: base && last ? Math.round((last.at - base.at) / HOUR_MS) : null,
      };
    });
    return { scanner: scanner !== null, measuring: busy, paused, measuredAt: saved.measuredAt, volumes: out, growth: saved.growth };
  }

  /** A round by itself: a day after the last one began, and never on a hot computer. */
  function due(): boolean {
    const last = saved.startedAt ?? saved.measuredAt;
    return !busy && !hot() && (!last || now() - Date.parse(last) >= DAY_MS);
  }

  /** Every machine measures itself, a node too: measuring removes nothing. */
  function start(): void {
    setInterval(() => {
      if (!due()) return;
      void measure().catch((e) => console.warn("[disk-map] round failed:", e instanceof Error ? e.message : e));
    }, TICK_MS).unref?.();
  }

  return { state, measure, stop, due, start };
}

export type DiskMapService = ReturnType<typeof createDiskMapService>;
