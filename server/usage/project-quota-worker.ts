/**
 * `projectQuota` run off the main thread.
 *
 * One run walks ~13k transcripts and scans a week of messages: about 1.7 s on
 * the event loop, the source of the periodic `[LAG] loop stopped` lines
 * (2026-12-15). The database is opened read-only here; the main thread keeps
 * its own connection and applies the current limits to the answer.
 */
import { Database } from "bun:sqlite";
import { projectQuota } from "./project-quota";

export interface QuotaWorkerRequest { id: number; dbPath: string; now: number }

declare const self: { onmessage: ((e: { data: QuotaWorkerRequest }) => void) | null; postMessage(v: unknown): void };

self.onmessage = (e) => {
  const req = e.data;
  let db: Database | null = null;
  try {
    db = new Database(req.dbPath, { readonly: true });
    self.postMessage({ id: req.id, data: projectQuota(db, { now: req.now }) });
  } catch (err) {
    self.postMessage({ id: req.id, error: String(err) });
  } finally {
    db?.close();
  }
};
