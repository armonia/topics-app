/**
 * Watches ONE folder, non-recursively, without `fs.watch`.
 *
 * WHY. On macOS `fs.watch` on a folder registers with `fseventsd` synchronously
 * on the calling thread. With the icon watch arming folders inside a request,
 * that held the event loop up to 15.2 s ([LAG] profiles of 25/12/2026, ten
 * stalls, 84 s in a day, `projectsRouter -> observe -> watch`). Listing and
 * stating a folder off the loop costs nothing anybody waits for.
 *
 * WHAT COUNTS AS A CHANGE. The same as for a folder watch: an entry appears,
 * goes away, or a file in it is rewritten. A subfolder counts by presence only.
 */
import { readdirSync, statSync, type Stats } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

export interface DirHandle { close(): void }

/** Shortest quiet time between the end of one round over all folders and the next one. */
const POLL_MS = 1_500;
/**
 * The quiet time is also this many times the last round, so the watch stays a small share of
 * one core however many folders there are: 74 real folders (2,016 files) took 382 ms a round
 * and 81 ms of CPU on the loaded Mac of 25/12/2026, 4% of a core at a fixed 1.5 s.
 */
const REST_PER_ROUND = 40;
/**
 * The rest never grows past this: a round is slow in wall time on a loaded machine while its CPU stays
 * the same, and an icon just changed must not wait for that. The 74 folders above cost 2.4% of a core here.
 */
const MAX_REST_MS = 3_000;

interface Polled {
  dir: string;
  wants: (name: string) => boolean;
  onEntry: (name: string) => void;
  onError: () => void;
  seen: Map<string, string>;
}

const polled = new Set<Polled>();
let timer: ReturnType<typeof setTimeout> | null = null;
let running = false;
let lastRoundMs = 0;

/** The pause after a round that took `roundMs`. */
export function pollRestMs(roundMs: number): number {
  return Math.min(MAX_REST_MS, Math.max(POLL_MS, Math.round(roundMs * REST_PER_ROUND)));
}

const fileSignature = (s: Stats) => `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;

/** The first picture is taken on the spot: a change right after arming must not be missed. */
function listNow(p: Polled): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of readdirSync(p.dir, { withFileTypes: true })) {
    if (!p.wants(e.name)) continue;
    if (e.isDirectory()) { out.set(e.name, "dir"); continue; }
    try { out.set(e.name, fileSignature(statSync(join(p.dir, e.name)))); } catch { /* gone meanwhile */ }
  }
  return out;
}

async function list(p: Polled): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const entries = await readdir(p.dir, { withFileTypes: true });
  for (const e of entries) {
    if (!p.wants(e.name)) continue;
    if (e.isDirectory()) { out.set(e.name, "dir"); continue; }
    try { out.set(e.name, fileSignature(await stat(join(p.dir, e.name)))); } catch { /* gone meanwhile */ }
  }
  return out;
}

async function check(p: Polled): Promise<void> {
  let now: Map<string, string>;
  try { now = await list(p); } catch {
    if (polled.delete(p)) p.onError();
    return;
  }
  if (!polled.has(p)) return;
  const before = p.seen;
  p.seen = now;
  for (const name of new Set([...before.keys(), ...now.keys()])) {
    if (before.get(name) !== now.get(name)) p.onEntry(name);
  }
}

/** One folder at a time, so a long list never fills the file thread pool. */
async function round(): Promise<void> {
  timer = null;
  running = true;
  const startedAt = performance.now();
  try {
    for (const p of [...polled]) if (polled.has(p)) await check(p);
  } finally {
    running = false;
    lastRoundMs = performance.now() - startedAt;
    schedule();
  }
}

function schedule(): void {
  if (timer || running || polled.size === 0) return;
  timer = setTimeout(() => { void round(); }, pollRestMs(lastRoundMs));
  timer.unref?.();
}

/** `null` when the folder cannot be read (it vanished between the check and here). */
export function pollDir(
  dir: string,
  wants: (name: string) => boolean,
  onEntry: (name: string) => void,
  onError: () => void,
): DirHandle | null {
  const p: Polled = { dir, wants, onEntry, onError, seen: new Map() };
  try { p.seen = listNow(p); } catch { return null; }
  polled.add(p);
  schedule();
  return {
    close() {
      polled.delete(p);
      if (polled.size === 0 && timer) { clearTimeout(timer); timer = null; }
    },
  };
}
