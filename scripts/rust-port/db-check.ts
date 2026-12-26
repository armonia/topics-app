/**
 * The check of a COPY of a real database, before and after it changes hands.
 *
 *   bun run scripts/rust-port/db-check.ts <db>          integrity, and text that is not UTF-8
 *   bun run scripts/rust-port/db-check.ts <db> <other>  the two, table by table and row by row
 *
 * Exit 1 on any finding. It prints table and column names, counts and rowids,
 * never a value. The files are opened read only.
 */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

export function tables(db: Database): string[] {
  return db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name",
    )
    .all()
    .map((row) => row.name);
}

const columns = (db: Database, table: string) =>
  db.query<{ name: string }, []>(`PRAGMA table_info(${quote(table)})`).all().map((row) => row.name).sort();

/** `bun:sqlite` replaces a bad byte with U+FFFD; the bytes themselves say. */
export function badText(db: Database): string[] {
  const strict = new TextDecoder("utf-8", { fatal: true });
  const found: string[] = [];
  for (const table of tables(db)) {
    for (const column of columns(db, table)) {
      const cell = quote(column);
      const rows = db.query<{ bytes: Uint8Array }, []>(
        `SELECT CAST(${cell} AS BLOB) AS bytes FROM ${quote(table)} WHERE typeof(${cell}) = 'text'`,
      );
      let bad = 0;
      for (const { bytes } of rows.iterate()) {
        try {
          strict.decode(bytes);
        } catch {
          bad++;
        }
      }
      if (bad > 0) found.push(`${table}.${column}: ${bad} row(s) of text that is not UTF-8`);
    }
  }
  return found;
}

/** A row read as bytes and storage class, so that 1, 1.0 and '1' differ. */
function rowHashes(db: Database, table: string, names: string[]): Map<string, number> {
  const list = names.map((n) => `typeof(${quote(n)}), hex(${quote(n)})`).join(", ");
  const seen = new Map<string, number>();
  for (const row of db.query(`SELECT ${list} FROM ${quote(table)}`).values()) {
    const key = createHash("sha256").update(JSON.stringify(row)).digest("hex");
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  return seen;
}

export function differences(a: Database, b: Database): string[] {
  const found: string[] = [];
  const left = new Set(tables(a));
  const right = new Set(tables(b));
  for (const table of [...new Set([...left, ...right])].sort()) {
    if (!left.has(table) || !right.has(table)) {
      found.push(`${table}: only in the ${left.has(table) ? "first" : "second"}`);
      continue;
    }
    const names = columns(a, table);
    if (names.join() !== columns(b, table).join()) {
      found.push(`${table}: columns differ`);
      continue;
    }
    const first = rowHashes(a, table, names);
    const second = rowHashes(b, table, names);
    let onlyFirst = 0;
    let onlySecond = 0;
    for (const key of new Set([...first.keys(), ...second.keys()])) {
      const gap = (first.get(key) ?? 0) - (second.get(key) ?? 0);
      if (gap > 0) onlyFirst += gap;
      else onlySecond -= gap;
    }
    if (onlyFirst || onlySecond) found.push(`${table}: ${onlyFirst} row(s) only in the first, ${onlySecond} only in the second`);
  }
  return found;
}

export function integrity(db: Database): string[] {
  const rows = db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all();
  return rows.map((r) => r.integrity_check).filter((line) => line !== "ok");
}

if (import.meta.main) {
  const paths = process.argv.slice(2);
  if (paths.length < 1 || paths.length > 2) {
    console.error("usage: db-check.ts <db> [<other db>]");
    process.exit(2);
  }
  const open = paths.map((path) => new Database(path, { readonly: true }));
  const found = [
    ...open.flatMap((db, i) => [...integrity(db), ...badText(db)].map((line) => `${paths[i]}: ${line}`)),
    ...(open.length === 2 ? differences(open[0]!, open[1]!) : []),
  ];
  for (const line of found) console.log(line);
  console.log(found.length === 0 ? "ok" : `${found.length} finding(s)`);
  process.exit(found.length === 0 ? 0 : 1);
}
