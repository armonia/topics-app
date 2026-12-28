/**
 * A statement compiled once per database and kept. Bun's own `db.query` keeps the first 20 of a database and
 * compiles every other one again at each call: on a running server that was 1.5 ms of every card read, all of it
 * compiling. Only for a constant text: values go in the parameters, or this map grows for ever.
 */
import type { Database, Statement } from "bun:sqlite";

const kept = new WeakMap<Database, Map<string, Statement>>();

export function keptStatement(db: Database, sql: string): Statement {
  let own = kept.get(db);
  if (!own) kept.set(db, own = new Map());
  let statement = own.get(sql);
  if (!statement) own.set(sql, statement = db.query(sql));
  return statement;
}
