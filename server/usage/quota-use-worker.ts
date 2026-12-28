/** `quotaUse` off the main thread, on a read-only connection: see `project-quota-worker.ts`. */
import { Database } from "bun:sqlite";
import { DAYS_PER_RUN, quotaUse } from "./quota-use";
import { dayStoreOf } from "./quota-use-days";

declare const self: { onmessage: ((e: { data: { dbPath: string; now: number } }) => void) | null; postMessage(v: unknown): void };

self.onmessage = (e) => {
  const { dbPath, now } = e.data;
  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    self.postMessage({ data: quotaUse(db, { now, store: dayStoreOf(dbPath), maxDays: DAYS_PER_RUN }) });
  } catch (err) {
    self.postMessage({ error: String(err) });
  } finally {
    db?.close();
  }
};
