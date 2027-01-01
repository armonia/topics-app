/**
 * One call of the records driver as data: the board it was asked on, what Rust
 * asked of its neighbours, what each of them answered and wrote, and what Rust
 * answered and wrote itself. `replay` gives Rust the same board and the same
 * answers and holds it to the rest.
 */
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { expect } from "bun:test";
import { receive, send } from "./records-bridge";

type Json = any;
/** Rows of the tables that have some, as lists in the order of `cols`. */
export type State = Record<string, Json[][]>;
export interface Schema { sql: string[]; cols: Record<string, string[]> }
/** A table after: each row is either the index it had before, or new. */
export type Delta = Record<string, Array<number | Json[]>>;
/**
 * In the cases file every row is kept once, in a pool: a board is a list of its
 * indexes, and a new row of a delta is `-(index + 1)`.
 */
export interface Pooled { schemas: Schema[]; pool: Json[][] }
const expandDelta = (delta: Record<string, number[]>, pool: Json[][]): Delta =>
  Object.fromEntries(Object.entries(delta).map(([table, rows]) => [table, rows.map((r) => (r < 0 ? pool[-r - 1]! : r))]));
export function expand(c: Json, pool: Json[][]): Call {
  return {
    ...c,
    ...(c.rows ? { rows: Object.fromEntries(Object.entries(c.rows as Record<string, number[]>).map(([table, at]) => [table, at.map((i) => pool[i]!)])) } : {}),
    turns: c.turns.map((t: Json) => ({ ...t, wrote: expandDelta(t.wrote, pool), effect: expandDelta(t.effect, pool) })),
    wrote: expandDelta(c.wrote, pool),
  };
}
export interface Turn { call: string; args: Json; wrote: Delta; reply: Json; effect: Delta }
export interface Call { op: string; args: Json; schema?: number; rows?: State; turns: Turn[]; end: Json; wrote: Delta }

function stateOf(db: Database, schema: Schema): State {
  const out: State = {};
  for (const table of Object.keys(schema.cols)) {
    const rows = db.query(`SELECT * FROM "${table}" ORDER BY rowid`).values() as Json[][];
    if (rows.length) out[table] = rows;
  }
  return out;
}

function diff(before: State, after: State): Delta {
  const out: Delta = {};
  for (const table of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const was = (before[table] ?? []).map((r) => JSON.stringify(r));
    const now = (after[table] ?? []).map((r) => JSON.stringify(r));
    if (was.join("\n") === now.join("\n")) continue;
    out[table] = now.map((text, i) => { const at = was.indexOf(text); return at < 0 ? after[table]![i]! : at; });
  }
  return out;
}

/** Puts `delta` into `db`, as the neighbour did: no trigger runs a second time. */
function apply(db: Database, schema: Schema, state: State, delta: Delta): void {
  if (!Object.keys(delta).length) return;
  const triggers = db.query("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'").all() as Json[];
  for (const { name } of triggers) db.run(`DROP TRIGGER "${name}"`);
  for (const [table, rows] of Object.entries(delta)) {
    db.run(`DELETE FROM "${table}"`);
    const names = schema.cols[table]!;
    const insert = db.prepare(`INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`);
    for (const row of rows) insert.run(...(typeof row === "number" ? state[table]![row]! : row));
  }
  for (const { sql } of triggers) db.run(sql);
}

function restore(file: string, schema: Schema, rows: State): Database {
  rmSync(file, { force: true });
  writeFileSync(file, "");
  const db = new Database(file);
  db.run("PRAGMA foreign_keys = OFF");
  db.run("PRAGMA synchronous = OFF");
  for (const sql of schema.sql) if (!/^CREATE\s+TRIGGER/i.test(sql)) db.run(sql);
  apply(db, schema, {}, rows as Delta);
  for (const sql of schema.sql) if (/^CREATE\s+TRIGGER/i.test(sql)) db.run(sql);
  return db;
}

export interface Played {
  /** What Rust asked of its neighbours, in order. */
  calls: Array<[string, Json]>;
  end: Json;
  db: Database | null;
}

const TIME = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(\.\d+)?Z?$/;
/** A time Rust or SQLite has just read from the clock stands for the one they read when the case was taken. */
function atRecordedTime(got: unknown, want: unknown): unknown {
  if (typeof got === "string" && typeof want === "string" && got !== want && TIME.test(got) && TIME.test(want)) {
    const at = Date.parse(got.endsWith("Z") ? got : `${got.replace(" ", "T")}Z`);
    return Math.abs(Date.now() - at) < 600_000 ? want : got;
  }
  if (Array.isArray(got) && Array.isArray(want)) return got.map((v, i) => atRecordedTime(v, want[i]));
  if (got && want && typeof got === "object" && typeof want === "object") {
    return Object.fromEntries(Object.entries(got).map(([k, v]) => [k, atRecordedTime(v, (want as Json)[k])]));
  }
  return got;
}
const held = (got: unknown, want: unknown) => expect(atRecordedTime(got, want)).toEqual(want);

let files = 0;
/** `folder` holds the databases of the run. */
export function replay(kept: Json, { schemas, pool }: Pooled, folder: string, where = ""): Played {
  const c = expand(kept, pool);
  where ||= c.op;
  const schema = c.schema === undefined ? null : schemas[c.schema]!;
  const db = schema && restore(`${folder}/replay-${++files}.db`, schema, c.rows!);
  let state: State = c.rows ?? {};
  const now = () => (schema ? stateOf(db!, schema) : {});
  const calls: Played["calls"] = [];
  // The files the board's paths pointed at when the case was taken.
  for (const file of (kept.files ?? []) as string[]) {
    mkdirSync(dirname(file), { recursive: true });
    if (!existsSync(file)) writeFileSync(file, "x");
  }
  send({ op: c.op, db: db?.filename ?? "", args: c.args });
  for (const [i, turn] of c.turns.entries()) {
    const asked = receive();
    held({ where, turn: i, call: asked.call, args: asked.args ?? null }, { where, turn: i, call: turn.call, args: turn.args });
    calls.push([asked.call, asked.args]);
    const seen = now();
    held({ where, turn: i, wrote: diff(state, seen) }, { where, turn: i, wrote: turn.wrote });
    if (schema) apply(db!, schema, seen, turn.effect);
    state = now();
    send(turn.reply);
  }
  const end = receive();
  held({ where, end }, { where, end: c.end });
  held({ where, wrote: diff(state, now()) }, { where, wrote: c.wrote });
  return { calls, end, db };
}
