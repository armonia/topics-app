/**
 * What a replay of `ci-phase.test.ts` needs: the rows of the board as they were
 * and as the host left them, and the files a call found. A taped call holds its
 * arguments, those files and rows, and every question Rust asked its host with
 * the answer and what answering changed.
 */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync, mkdirSync, rmSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";

type Json = any;
export type State = Record<string, Json[][]>;
export interface Schema { sql: string[]; cols: Record<string, string[]> }
/** A table after: each row is either the index it had before, or new. */
export type Delta = Record<string, Array<number | Json[]>>;
/** A file of a tree: its path under the root, its text, or a size when it is all zeros. */
export type Tree = Array<{ path: string; text?: string; base64?: string; zeros?: number; dir?: boolean; mode?: number }>;

export function stateOf(db: Database, schema: Schema): State {
  const out: State = {};
  for (const table of Object.keys(schema.cols)) {
    const rows = db.query(`SELECT * FROM "${table}" ORDER BY rowid`).values() as Json[][];
    if (rows.length) out[table] = rows;
  }
  return out;
}

export function diff(before: State, after: State): Delta {
  const out: Delta = {};
  for (const table of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const was = (before[table] ?? []).map((r) => JSON.stringify(r));
    const now = (after[table] ?? []).map((r) => JSON.stringify(r));
    if (was.join("\n") === now.join("\n")) continue;
    out[table] = now.map((text, i) => { const at = was.indexOf(text); return at < 0 ? after[table]![i]! : at; });
  }
  return out;
}

/** Puts `delta` into `db`, as the host did: no trigger runs a second time. */
export function apply(db: Database, schema: Schema, state: State, delta: Delta): void {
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

const filesUnder = (root: string, at = ""): string[] =>
  readdirSync(join(root, at), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? [`${at}${e.name}/`, ...filesUnder(root, `${at}${e.name}/`)] : [`${at}${e.name}`])).sort();

/** The file or folder at `root`, whole. `skip` leaves a subfolder out. */
export function treeOf(root: string, skip?: string): Tree {
  if (!existsSync(root)) return [];
  const paths = lstatSync(root).isDirectory() ? ["", ...filesUnder(root)] : [""];
  return paths.filter((p) => !skip || !p.startsWith(skip)).map((path) => {
    const full = join(root, path);
    const stat = lstatSync(full);
    if (stat.isDirectory()) return { path, dir: true };
    const bytes = stat.isFile() ? readFileSync(full) : Buffer.alloc(0);
    const mode = stat.mode & 0o111 ? { mode: 0o755 } : {};
    if (bytes.length > 4096 && bytes.every((b) => b === 0)) return { path, zeros: bytes.length, ...mode };
    const text = bytes.toString("utf8");
    return Buffer.from(text).equals(bytes) ? { path, text, ...mode } : { path, base64: bytes.toString("base64"), ...mode };
  });
}

export function plant(root: string, tree: Tree): void {
  for (const f of tree) {
    const full = f.path ? join(root, f.path) : root;
    if (f.dir) { mkdirSync(full, { recursive: true }); continue; }
    mkdirSync(dirname(full), { recursive: true });
    rmSync(full, { force: true });
    writeFileSync(full, f.zeros !== undefined ? Buffer.alloc(f.zeros) : f.base64 !== undefined ? Buffer.from(f.base64, "base64") : f.text!);
    if (f.mode) chmodSync(full, f.mode);
  }
}

/** What a folder holds, by name and content. */
export const listing = (root: string): Array<[string, string]> =>
  treeOf(root).map((f) => [f.path, f.dir ? "/" : createHash("sha1").update(f.zeros !== undefined ? `0:${f.zeros}` : f.base64 ?? f.text!).digest("hex").slice(0, 10)]);

/** The folder a `gh run download` was told to fill. */
export const downloadDir = (args: unknown[]): string | null => {
  const argv = args.find((a): a is string[] => Array.isArray(a) && a.includes("-D"));
  return argv ? argv[argv.indexOf("-D") + 1]! : null;
};
