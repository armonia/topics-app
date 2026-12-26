/**
 * The check of a database copy before it changes hands.
 *
 * @covers RUSTSRV-06
 */
import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { badText, differences, integrity } from "./db-check";

const make = (sql: string) => {
  const db = new Database(":memory:");
  db.exec(sql);
  return db;
};
const SEED = "CREATE TABLE t (id TEXT, n); INSERT INTO t VALUES ('a', 1), ('b', 2);";

describe("db-check", () => {
  it("finds text that is not UTF-8 and names no value", () => {
    const db = make(`${SEED} INSERT INTO t VALUES (CAST(X'61ff' AS TEXT), 3);`);
    expect(badText(db)).toEqual(["t.id: 1 row(s) of text that is not UTF-8"]);
    expect(integrity(db)).toEqual([]);
  });

  it("says two equal databases are equal", () => {
    expect(differences(make(SEED), make(SEED))).toEqual([]);
  });

  it("counts the rows that differ, also by storage class alone", () => {
    expect(differences(make(SEED), make(`${SEED} UPDATE t SET n = '2' WHERE id = 'b';`))).toEqual([
      "t: 1 row(s) only in the first, 1 only in the second",
    ]);
    expect(differences(make(SEED), make(`${SEED} CREATE TABLE u (x);`))).toEqual(["u: only in the second"]);
  });
});
