/**
 * The board's card count run off the main thread: a week of cards with their
 * threads and chat turns takes 0.9 s warm and several seconds cold, too long
 * for the event loop. The database is opened read-only here.
 */
import { Database } from "bun:sqlite";
import { cardAutonomy, type AutonomyQuery } from "./card-autonomy";

export interface AutonomyWorkerRequest { dbPath: string; query: AutonomyQuery }

declare const self: { onmessage: ((e: { data: AutonomyWorkerRequest }) => void) | null; postMessage(v: unknown): void };

self.onmessage = (e) => {
  let db: Database | null = null;
  try {
    db = new Database(e.data.dbPath, { readonly: true });
    self.postMessage({ data: cardAutonomy(db, e.data.query).totals });
  } catch (err) {
    self.postMessage({ error: String(err) });
  } finally {
    db?.close();
  }
};
