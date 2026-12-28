/**
 * `.changes` counts the rows of the statement alone, everywhere in the server.
 *
 * Bun 1.4.2 answers with the difference of `total_changes`, which includes the
 * rows written by triggers: with the watch of a deletion on (`chat-rows.ts`) a
 * claim that changed one row says 2, and `.changes === 1` reads «not mine». So
 * every write is counted again with SQLite's `changes()`, here, once, on
 * `Database` itself: code that reads `.changes` needs to know nothing about it.
 *
 * Importing this module installs it; whoever opens the database to write, or
 * creates triggers, imports it.
 */
import { Database } from "bun:sqlite";

type Result = { changes: number };
type Write = (this: Database, ...args: unknown[]) => Result;
type Statement = { run: (...args: unknown[]) => Result; get: (...args: unknown[]) => unknown };

const COUNTED = Symbol.for("topics.sqlite.directChanges");
const proto = Database.prototype as unknown as Record<string, unknown> & { [COUNTED]?: true };

if (!proto[COUNTED]) {
  proto[COUNTED] = true;
  const query = proto.query as (this: Database, ...args: unknown[]) => Statement;
  const prepare = proto.prepare as typeof query;

  /** Nothing was written when the total did not move: `changes()` would be the one of an earlier write. */
  const direct = (db: Database, result: Result): Result => {
    if (result.changes > 0) result.changes = (query.call(db, "SELECT changes() AS n").get() as { n: number }).n;
    return result;
  };
  const counted = (db: Database, statement: Statement & { [COUNTED]?: true }): Statement => {
    if (statement[COUNTED]) return statement;
    const run = statement.run;
    statement[COUNTED] = true;
    statement.run = (...args) => direct(db, run.apply(statement, args));
    return statement;
  };

  for (const [name, make] of [["query", query], ["prepare", prepare]] as const) {
    proto[name] = function (this: Database, ...args: unknown[]) {
      return counted(this, make.apply(this, args));
    };
  }
  for (const name of ["run", "exec"]) {
    const write = proto[name] as Write;
    proto[name] = function (this: Database, ...args: unknown[]) {
      return direct(this, write.apply(this, args));
    };
  }
}
