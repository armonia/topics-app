/**
 * The days already counted for the Usage page, one small file each beside the
 * database (`quota-use/<midnight ms>.json`). The name is the instant the day
 * began, so a move to another time zone reads other files, never wrong ones.
 * Bun and Rust write the same shape: either server reads what the other left.
 */
import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** The calls of a day that agree on everything the page can group by. */
export interface QuotaUseCell {
  project: string | null;
  projectName: string;
  /** Opened by a person; false is automatic work. */
  hand: boolean;
  chat: string | null;
  model: string | null;
  person: string | null;
  request: string | null;
  requestText: string;
  points: number;
  calls: number;
  lastAtMs: number;
}

export interface QuotaUseDayBook {
  v: 1;
  startMs: number;
  total: number;
  /** Points of the hours in which no call was seen. */
  unseen: number;
  unseenLastMs: number | null;
  cells: QuotaUseCell[];
}

export interface DayStore {
  read(startMs: number): QuotaUseDayBook | null;
  write(book: QuotaUseDayBook): void;
  /** Counts every day again: after two people became one, or a project moved. */
  clear(): void;
}

/** Days older than any window, plus some slack for a zone change. */
const KEEP_MS = 40 * 86_400_000;

export function dayStoreAt(dir: string): DayStore {
  const file = (startMs: number) => join(dir, `${startMs}.json`);
  const drop = (gone: (startMs: number) => boolean) => {
    let names: string[];
    try { names = readdirSync(dir); } catch { return; }
    for (const name of names) {
      const at = /^(\d+)\.json$/.exec(name);
      if (at && gone(Number(at[1]))) try { unlinkSync(join(dir, name)); } catch { /* already gone */ }
    }
  };
  return {
    read(startMs) {
      try {
        const book = JSON.parse(readFileSync(file(startMs), "utf8")) as QuotaUseDayBook;
        return book?.v === 1 && book.startMs === startMs && Array.isArray(book.cells) ? book : null;
      } catch { return null; }
    },
    write(book) {
      try {
        mkdirSync(dir, { recursive: true });
        const tmp = `${file(book.startMs)}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify(book));
        renameSync(tmp, file(book.startMs));
        drop((startMs) => startMs < book.startMs - KEEP_MS);
      } catch (err) { console.warn("[quota-use] day not kept:", (err as Error).message); }
    },
    clear() { drop(() => true); },
  };
}

/** The store beside a database; none for one in memory. */
export function dayStoreOf(dbPath: string): DayStore | null {
  return !dbPath || dbPath === ":memory:" ? null : dayStoreAt(join(dirname(dbPath), "quota-use"));
}
