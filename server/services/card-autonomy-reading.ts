/**
 * The count the board's settings show, never computed on the caller's thread: a
 * Worker does it and the answer is kept in memory. A reading older than the TTL
 * is served at once while a new one is computed behind it.
 */
import type { Database } from "bun:sqlite";
import { cardAutonomy, type AutonomyQuery, type Tally } from "./card-autonomy";

export const AUTONOMY_TTL_MS = 5 * 60_000;
const TIMEOUT_MS = 120_000;
const WINDOW_MS = 7 * 86_400_000;

interface Slot { reading: { at: number; totals: Tally } | null; pending: Promise<Tally> | null }
const slots = new WeakMap<Database, Map<string, Slot>>();

/** Where the worker module lives: next to this file, or at the compiled binary's root. */
export function autonomyWorkerSpec(moduleUrl: string = import.meta.url, main: string = Bun.main): string {
  if (/\$bunfs|~BUN|%7EBUN/i.test(moduleUrl) || /\$bunfs|~BUN/i.test(main)) return "./services/card-autonomy-worker.ts";
  return new URL("./card-autonomy-worker.ts", moduleUrl).href;
}

function compute(db: Database, query: AutonomyQuery): Promise<Tally> {
  const dbPath = db.filename;
  // An in-memory database cannot be opened by another thread: only tests have one.
  if (!dbPath || dbPath === ":memory:") return Promise.resolve().then(() => cardAutonomy(db, query).totals);
  return new Promise<Tally>((resolve, reject) => {
    const worker = new Worker(autonomyWorkerSpec());
    const done = (fn: () => void) => { clearTimeout(timer); worker.terminate(); fn(); };
    const timer = setTimeout(() => done(() => reject(new Error("card autonomy worker timed out"))), TIMEOUT_MS);
    (worker as unknown as { unref?: () => void }).unref?.();
    worker.onmessage = (e: MessageEvent<{ data?: Tally; error?: string }>) => {
      const m = e.data;
      done(() => (m.data ? resolve(m.data) : reject(new Error(m.error ?? "card autonomy worker failed"))));
    };
    worker.onerror = (err) => done(() => reject(new Error((err as ErrorEvent).message ?? "card autonomy worker crashed")));
    worker.postMessage({ dbPath, query });
  });
}

/** One board's totals over the last 7 days. Only the first call for a board waits; a failed first read rejects. */
export function boardAutonomy(db: Database, projectId: string, now: number = Date.now()): Promise<Tally> {
  let boards = slots.get(db);
  if (!boards) slots.set(db, (boards = new Map()));
  let slot = boards.get(projectId);
  if (!slot) boards.set(projectId, (slot = { reading: null, pending: null }));
  const s = slot;
  if (s.reading && now - s.reading.at < AUTONOMY_TTL_MS) return Promise.resolve(s.reading.totals);
  s.pending ??= compute(db, { from: new Date(now - WINDOW_MS).toISOString(), to: new Date(now + 1).toISOString(), projectId })
    .then((totals) => { s.reading = { at: now, totals }; return totals; })
    .finally(() => { s.pending = null; });
  if (!s.reading) return s.pending;
  s.pending.catch((err) => console.warn("[card-autonomy] recompute failed:", (err as Error).message));
  return Promise.resolve(s.reading.totals);
}
