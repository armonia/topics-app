/**
 * The harness of the parity cases: Rust through `src/bin/driver.rs`, on a copy
 * of a seeded database, held to what the reference answered (`<test>.cases.json`;
 * `pure.test.ts` asks `shared/*` directly).
 *
 *   cargo build --release --manifest-path native/server-tasks/Cargo.toml
 *   cargo build --release --manifest-path native/server-db/Cargo.toml
 *   bun test ./native/server-tasks/parity
 */
import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

export const DRIVER = process.env.TOPICS_TASKS_DRIVER
  ?? join(import.meta.dir, "../target/release", process.platform === "win32" ? "driver.exe" : "driver");

export interface Outcome {
  ok?: unknown;
  err?: { code: string; message: string };
}

export interface Request {
  fn: string;
  args?: unknown;
  db?: string;
  now?: string;
  answers?: Record<string, unknown>;
}

export function startRust(env: Record<string, string> = {}) {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-tasks/Cargo.toml`);
  const child = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, ...env } });
  const waiting: Array<(line: string) => void> = [];
  createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.(line));
  return {
    ask(request: Request): Promise<Outcome & { calls?: unknown[] }> {
      return new Promise((done) => {
        waiting.push((line) => done(JSON.parse(line)));
        child.stdin!.write(`${JSON.stringify(request)}\n`);
      });
    },
    stop: () => void child.stdin!.end(),
  };
}

/** What Bun's side answers, in the shape of the driver: the value after a JSON round trip, or the error. */
export function outcomeOf(run: () => unknown): Outcome {
  try {
    return { ok: JSON.parse(JSON.stringify(run() ?? null)) };
  } catch (error) {
    const e = error as { code?: string; message: string };
    return { err: { code: e.code ?? "internal", message: e.message } };
  }
}

/** Card fields the Bun server never had: the dependency chain (`service/deps.rs`), who wrote the card's question, until when an unclear one is held back (a wall-clock time), and the pull request a card waits for. */
const RUST_ONLY = new Set(["blockedByPr", "waitsOn", "blockers", "blocking", "humanAskAuthor", "unclearUntil"]);
/** A question drawn on a card names its row (`service/mapping.rs`), so its button says what it answers. Bun's rows had no name there. */
const unnamed = (rows: unknown): unknown => (Array.isArray(rows) ? rows.map(({ id: _id, ...row }) => row) : rows);
export const sharedWithBun = <T>(value: T): T =>
  JSON.parse(JSON.stringify(value ?? null), (k, v) => (RUST_ONLY.has(k) ? undefined : k === "recentComments" ? unnamed(v) : v)) as T;

const started = Date.now() - 1000;
/** One hour before the run: the zero of the seeds that must be recent. */
export const CLOCK = started - 60 * 60_000;
/**
 * Instants of this run's clock cannot be recorded as they are: the ones written
 * during it (database triggers) become `<now>`, the seeded ones their offset.
 */
export const masked = <T>(value: T): T => JSON.parse(JSON.stringify(value ?? null).replace(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(\.\d{3}Z)?/g, (t) => maskedInstant(t, started, Date.now()))) as T;

/** One instant of `masked`, for a run that began at `started`. */
export function maskedInstant(t: string, started: number, now: number): string {
  const ms = Date.parse(t.includes("T") ? t : `${t.replace(" ", "T")}Z`);
  const clock = started - 60 * 60_000;
  // Ahead of the clock by seconds: the machine set it back since (a virtual one does, every half minute).
  if (ms > now + 1000) return t.endsWith(":00.000Z") || ms > now + 60_000 ? t : "<now>";
  if (ms < clock - 1000) return t;
  // First: a trigger can write on the stroke of a minute, and that is no literal.
  if (ms >= started - 1000) return "<now>";
  // A literal of a case (whole minute, `:00.000Z`) stays itself, also in the hour it names.
  return t.endsWith(":00.000Z") ? t : `<+${ms - clock}>`;
}

/** Object keys in one order, for values whose order says nothing. */
export const sorted = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null, (_k, v) =>
  v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));

/** A long answer is recorded as its hash. */
export function kept(value: unknown): unknown {
  const text = JSON.stringify(value ?? null);
  return text.length > 300 ? { hash: Bun.hash(text).toString(36), length: text.length } : JSON.parse(text);
}

type Row = Record<string, unknown>;
type Dump = Record<string, Row[]>;

/** Every row of every table, by rowid. */
export function snapshot(path: string): Dump {
  const db = new Database(path, { readonly: true });
  const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
  const out = Object.fromEntries(tables.map((t) => [t.name, db.query(`SELECT rowid AS _row, * FROM "${t.name}" ORDER BY rowid`).all() as Row[]]));
  db.close();
  return out;
}

/**
 * What a case did to the seeded database: per table the new rows (without their
 * empty and default cells, so a later migration does not move them), the changed
 * cells and the rows gone.
 */
export function rowChanges(path: string, before: Dump, mask: string[] = [], hide: <T>(v: T) => T = (v) => v): Record<string, unknown> {
  const after = snapshot(path);
  const db = new Database(path, { readonly: true });
  const out: Record<string, unknown> = {};
  for (const [table, rows] of Object.entries(after)) {
    if (mask.includes(table)) continue;
    const defaults = new Map((db.query(`PRAGMA table_info("${table}")`).all() as Array<{ name: string; dflt_value: string | null }>)
      .map((c) => [c.name, c.dflt_value === null ? null : c.dflt_value.replace(/^'(.*)'$/, "$1")]));
    const old = new Map((before[table] ?? []).map((r) => [r._row, r]));
    const changes: unknown[] = [];
    for (const row of rows) {
      const was = old.get(row._row);
      old.delete(row._row);
      const cells = Object.entries(row).filter(([k, v]) => k !== "_row" && (was ? was[k] !== v : v !== null && String(v) !== defaults.get(k)));
      if (!was || cells.length) changes.push({ [was ? "set" : "new"]: row._row, ...Object.fromEntries(cells.sort(([a], [b]) => (a < b ? -1 : 1))) });
    }
    for (const gone of old.keys()) changes.push({ gone });
    if (changes.length) out[table] = kept(hide(masked(changes)));
  }
  db.close();
  return out;
}

/** The same seeded database twice: `bun` in this process, `rustPath` for the driver. */
export function twins(seed: Database) {
  // A Bun test earlier in the same run may have pointed TMPDIR at a folder it removed.
  mkdirSync(tmpdir(), { recursive: true });
  const dir = mkdtempSync(join(tmpdir(), "tasks-parity-"));
  const bytes = seed.serialize();
  const bunPath = join(dir, "bun.db");
  const rustPath = join(dir, "rust.db");
  writeFileSync(bunPath, bytes);
  writeFileSync(rustPath, bytes);
  const bun = new Database(bunPath);
  bun.run("PRAGMA foreign_keys = ON");
  return {
    bun,
    rustPath,
    /** Every row of every table of one side. */
    dump(side: "bun" | "rust"): Record<string, unknown[]> {
      const db = side === "bun" ? bun : new Database(rustPath, { readonly: true });
      const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[];
      const out = Object.fromEntries(tables.map((t) => [t.name, db.query(`SELECT * FROM "${t.name}" ORDER BY rowid`).all()]));
      if (side === "rust") db.close();
      return out;
    },
    close() {
      bun.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
