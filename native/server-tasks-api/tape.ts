/**
 * The neighbours of the crate as a tape: every port it called, the arguments it
 * gave, what was answered and what the answer changed in the rows the crate reads
 * itself. Repeated values are stored once.
 */
import type { Database } from "bun:sqlite";
import { migratedDatabase } from "../chat-schema";
import type { recordedCases } from "../recorded";

/** The tables the crate (and the step owners it asks) reads with its own SQL. */
const WATCHED = ["approvals", "board_settings", "board_step_owners", "card_holds", "card_step_log", "card_step_owners", "messages", "projects", "tasks"];

type Row = Record<string, unknown>;
export type Rows = Record<string, Row[]>;
export type Change = [table: string, op: "gone" | "set" | "new", rowid: number, cells?: Row];

export function snapshot(db: Database): Rows {
  return Object.fromEntries(WATCHED.map((t) => [t, db.query(`SELECT rowid AS _row, * FROM ${t} ORDER BY rowid`).all() as Row[]]));
}

export function changes(before: Rows, after: Rows): Change[] {
  const out: Change[] = [];
  for (const table of WATCHED) {
    const old = new Map(before[table]!.map((r) => [r._row, r]));
    for (const { _row, ...row } of after[table]!) {
      const was = old.get(_row);
      old.delete(_row);
      const cells = Object.fromEntries(Object.entries(row).filter(([k, v]) => (was ? was[k] !== v : v !== null)));
      if (!was) out.push([table, "new", _row as number, cells]);
      else if (Object.keys(cells).length) out.push([table, "set", _row as number, cells]);
    }
    for (const rowid of old.keys()) out.push([table, "gone", rowid as number]);
  }
  return out;
}

export function apply(db: Database, list: Change[]): void {
  const order = { gone: 0, set: 1, new: 2 };
  for (const [table, op, rowid, cells] of [...list].sort((a, b) => order[a[1]] - order[b[1]])) {
    const names = Object.keys(cells ?? {});
    const values = Object.values(cells ?? {}) as never[];
    if (op === "gone") db.run(`DELETE FROM ${table} WHERE rowid = ?`, [rowid]);
    else if (op === "set") db.run(`UPDATE ${table} SET ${names.map((n) => `"${n}" = ?`).join(", ")} WHERE rowid = ?`, [...values, rowid as never]);
    else db.run(`INSERT OR REPLACE INTO ${table} (rowid, ${names.map((n) => `"${n}"`).join(", ")}) VALUES (?, ${names.map(() => "?").join(", ")})`, [rowid as never, ...values]);
  }
}

/** A database of the real schema with nothing in the watched tables, and nothing that writes on its own. */
export function emptyDatabase(path: string): Database {
  const db = migratedDatabase(path);
  db.run("PRAGMA foreign_keys = OFF");
  for (const { name } of db.query("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as { name: string }[]) db.run(`DROP TRIGGER "${name}"`);
  for (const table of WATCHED) db.run(`DELETE FROM ${table}`);
  db.run("PRAGMA journal_mode = WAL");
  return db;
}

/** Objects stored once: `pack` leaves a reference, `unpack` follows it. */
export function store(cases: ReturnType<typeof recordedCases>) {
  const known = new Map<string, unknown>();
  const pack = (value: unknown): unknown => {
    if (!value || typeof value !== "object") return value;
    const packed = Array.isArray(value) ? value.map(pack) : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, pack(v)]));
    const text = JSON.stringify(packed);
    if (text.length <= 160) return packed;
    const id = Bun.hash(text).toString(36);
    if (!known.has(id)) known.set(id, cases.take(`§${id}`, () => packed));
    return { "§": id };
  };
  const unpack = (value: any): any => { // allow-any: recorded JSON
    if (!value || typeof value !== "object") return value;
    if (typeof value["§"] === "string") {
      const id = value["§"] as string;
      if (!known.has(id)) known.set(id, cases.take(`§${id}`));
      return unpack(known.get(id));
    }
    return Array.isArray(value) ? value.map(unpack) : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unpack(v)]));
  };
  return { pack, unpack };
}
