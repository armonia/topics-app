/**
 * The last count of the Usage page, ready: a reader gets it at once and a run
 * older than the TTL is replaced behind it (as `sharedProjectQuota`). After an
 * install the older days follow by themselves, in the next run.
 */
import type { Database } from "bun:sqlite";
import { quotaUse, type QuotaUseBook } from "./quota-use";

export const QUOTA_USE_TTL_MS = 5 * 60_000;
const TIMEOUT_MS = 10 * 60_000;

export type QuotaUseRunner = (db: Database, now: number) => Promise<QuotaUseBook>;

function workerSpec(): string {
  const main = typeof Bun !== "undefined" ? Bun.main : "";
  if (/\$bunfs|~BUN|%7EBUN/i.test(import.meta.url) || /\$bunfs|~BUN/i.test(main)) return "./usage/quota-use-worker.ts";
  return new URL("./quota-use-worker.ts", import.meta.url).href;
}

const workerRunner: QuotaUseRunner = (db, now) => {
  if (!db.filename || db.filename === ":memory:") return Promise.resolve().then(() => quotaUse(db, { now }));
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerSpec());
    const done = (fn: () => void) => { clearTimeout(timer); worker.terminate(); fn(); };
    const timer = setTimeout(() => done(() => reject(new Error("quota use worker timed out"))), TIMEOUT_MS);
    (worker as unknown as { unref?: () => void }).unref?.();
    worker.onmessage = (e: MessageEvent<{ data?: QuotaUseBook; error?: string }>) =>
      done(() => (e.data.data ? resolve(e.data.data) : reject(new Error(e.data.error ?? "quota use worker failed"))));
    worker.onerror = (err) => done(() => reject(new Error((err as ErrorEvent).message ?? "quota use worker crashed")));
    worker.postMessage({ dbPath: db.filename, now });
  });
};

let runner: QuotaUseRunner = workerRunner;
/** @internal Test seam; no argument restores the worker. */
export function setQuotaUseRunnerForTests(r?: QuotaUseRunner): void { runner = r ?? workerRunner; }

interface Slot { at: number; book: QuotaUseBook | null; pending: Promise<QuotaUseBook> | null }
const slots = new WeakMap<Database, Slot>();

function run(db: Database, slot: Slot, now: number): Promise<QuotaUseBook> {
  if (slot.pending) return slot.pending;
  const before = slot.book?.[30].pendingDays ?? Infinity;
  const pending = runner(db, now).then((book) => {
    slot.book = book;
    slot.at = now;
    return book;
  }).finally(() => { slot.pending = null; });
  slot.pending = pending;
  // Only while it gets somewhere: where the days cannot be kept (a full disk), every run leaves the same ones pending.
  void pending.then((book) => {
    const left = book[30].pendingDays;
    if (left > 0 && left < before) void run(db, slot, Date.now()).catch(() => {});
  }, () => {});
  return pending;
}

/** The last count, now; the first reader waits for it, and gets its error. */
export async function sharedQuotaUse(db: Database, now: number = Date.now()): Promise<QuotaUseBook> {
  let slot = slots.get(db);
  if (!slot) slots.set(db, (slot = { at: 0, book: null, pending: null }));
  if (slot.book && now - slot.at < QUOTA_USE_TTL_MS) return slot.book;
  const next = run(db, slot, now);
  if (!slot.book) return next;
  next.catch((err: Error) => console.warn("[quota-use] recount failed:", err.message));
  return slot.book;
}

/** Forgets the last count: who did the work has just changed. */
export function dropQuotaUse(db: Database): void { slots.delete(db); }
