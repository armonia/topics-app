/**
 * The neighbours of the crate as a tape: every port it called, the arguments it
 * gave, what was answered and what the answer changed in the rows the crate reads
 * itself. Repeated values are stored once.
 */
import type { Database } from "bun:sqlite";
import { migratedDatabase } from "../chat-schema";
import type { recordedCases } from "../recorded";
import type { PortHandler } from "./driver";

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

interface Call { name: string; args: unknown; ok?: unknown; err?: any; rows: Change[]; events: unknown[]; asked: unknown[] } // allow-any: a port's error
export interface Exchange { rows: Change[]; calls: Call[]; answer: unknown }

/** The neighbours as a test plays them: one recorded exchange per request. */
export function tapePlayer(cases: ReturnType<typeof recordedCases>, hidden: (text: string) => string) {
  const tape = store(cases);
  /** The database the crate reads, and what the neighbours last left in it. */
  let mine: Database;
  let left: Rows;
  const written: Change[] = [];
  /** The exchange being played, and what differs from it. */
  let playing: Call[] = [];
  let anyOrder = false;
  const off: string[] = [];
  const broadcasts: unknown[] = [];
  const log: unknown[] = [];
  /** Every call of the crate, for the tests that look at what was asked. */
  const asked: Array<[string, any[]]> = []; // allow-any: a port's arguments

  /** The arguments as they are compared: no instant of a run, long ones as a hash. */
  const compared = (name: string, args: unknown[]): unknown => {
    const text = hidden(JSON.stringify(args))
      .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z?/g, "<time>")
      .replace(/\b1[6-9]\d{11}\b/g, "0");
    return text.length > 200 ? `${name} ${Bun.hash(text).toString(36)}` : JSON.parse(text);
  };

  const still = (where: string) => {
    const now = changes(left, snapshot(mine));
    if (now.length) written.push(...now), off.push(`the crate wrote rows of its own, at ${where}`);
  };

  const port: PortHandler = (name, args) => {
    still(name);
    // The rules and writes on a person's question (`service/ask_fields.rs`) are newer than the tape: here they
    // refuse nothing and write nothing.
    if (name === "delivery_ask_refusal" || name === "comment_ask_refusal" || name === "store_comment_ask" || name === "comment_as_question") return null;
    if (name === "ask_patch_errors") return [];
    if (name === "write_ask_fields") return { ok: true };
    // A card that runs on another computer is looked up there first (MACHINE-87), newer than the tape: here none does.
    if (name === "dispatcher_node_run_doing") return null;
    if (name === "host_has" && args[0] === "dispatcher" && playing[0]?.name !== "host_has") return false;
    asked.push([name, args]);
    const got = hidden(JSON.stringify(compared(name, args)));
    const same = (c: Call) => c.name === name && hidden(JSON.stringify(c.args)) === got;
    // The paths of the projects are asked in the order the rows come out, which no query fixes.
    const unordered = anyOrder || name === "project_id_for_path";
    const call = playing.splice(unordered ? Math.max(playing.findIndex(same), 0) : 0, 1)[0];
    if (!call || call.name !== name) {
      off.push(`asked ${name} where the tape has ${call?.name ?? "nothing"}`);
      throw new Error("off the tape");
    }
    if (!same(call)) off.push(`${name} with ${JSON.stringify(args).slice(0, 600)}, the tape has ${JSON.stringify(call.args)}`);
    apply(mine, call.rows);
    left = snapshot(mine);
    broadcasts.push(...(name === "broadcast" ? [args[0]] : call.events));
    log.push(...call.asked);
    if (call.err) throw Object.assign(new Error(call.err.message), call.err);
    return call.ok;
  };

  return {
    port, off, broadcasts, log, asked, written,
    open(path: string) {
      mine = emptyDatabase(path);
      left = snapshot(mine);
    },
    close: () => mine?.close(),
    db: () => mine,
    /** Starts the next request: the rows the neighbours changed since the last one. */
    load(key: string, unordered = false): Exchange {
      const exchange = tape.unpack(cases.take(key)) as Exchange;
      off.splice(0);
      broadcasts.splice(0);
      log.splice(0);
      still("the start");
      apply(mine, exchange.rows);
      left = snapshot(mine);
      playing = exchange.calls;
      anyOrder = unordered;
      return exchange;
    },
    /** Ends it: every recorded call was asked and the crate wrote nothing. */
    finish() {
      if (playing.length) off.push(`never asked: ${playing.map((c) => c.name).join(", ")}`);
      still("the end");
    },
  };
}
