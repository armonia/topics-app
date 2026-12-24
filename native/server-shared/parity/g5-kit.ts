/** What the g5 parity tests share: seeded noise, database copies, comparison. */
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { initDatabase, closeDatabase, getDatabase } from "../../../server/db";
import { spawn } from "node:child_process";
import { bunSide, startDriver, type Answer } from "./harness";

export const REPO = resolve(import.meta.dir, "../../..");

/** Never the real home: every path of a test lives under this folder. */
export const root = realpathSync(mkdtempSync(join(tmpdir(), "g5-parity-")));
export const home = join(root, "home");
mkdirSync(home, { recursive: true });
process.env.HOME = home;

let template = "";
let copies = 0;

/** A database with Bun's real schema, built once from the migrations. */
export function fixtureTemplate(): string {
  if (template) return template;
  const base = join(root, "schema");
  const migrations = join(base, "server", "db", "migrations");
  mkdirSync(migrations, { recursive: true });
  for (const f of readdirSync(join(REPO, "server/db/migrations"))) {
    if (f.endsWith(".sql")) writeFileSync(join(migrations, f), readFileSync(join(REPO, "server/db/migrations", f), "utf8"));
  }
  process.env.DATA_DIR = join(base, "data");
  const log = console.log;
  console.log = () => {};
  try {
    initDatabase(base);
  } finally {
    console.log = log;
  }
  const db = getDatabase();
  template = join(root, "template.db");
  db.run(`VACUUM INTO '${template}'`);
  closeDatabase();
  delete process.env.DATA_DIR;
  return template;
}

/** Two copies of the same fixture: Bun works on one, Rust on the other. */
export function pair(seed: (db: Database) => void = () => {}) {
  const source = join(root, `seed-${++copies}.db`);
  copyFileSync(fixtureTemplate(), source);
  const db = new Database(source);
  db.run("PRAGMA journal_mode = DELETE");
  seed(db);
  db.close();
  const rustPath = `${source}.rust`;
  copyFileSync(source, rustPath);
  const bun = new Database(source);
  bun.run("PRAGMA foreign_keys = ON");
  return { bun, bunPath: source, rustPath };
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g;
const started = Date.now() - 1000;

/** Instants of this run and random ids, which the two sides cannot share. */
export function stable<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value ?? null)
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, (t) => {
        const ms = Date.parse(t);
        return ms >= started && ms <= Date.now() + 1000 ? "<now>" : t;
      })
      .replace(UUID, "<uuid>"),
  );
}

export function dump(path: string, tables: string[]) {
  const db = new Database(path, { readonly: true });
  const out = Object.fromEntries(tables.map((t) => [t, db.query(`SELECT * FROM ${t} ORDER BY rowid`).all()]));
  db.close();
  return stable(out);
}

/**
 * The harness's driver, read line by line on `\n` alone: its `readline` also
 * breaks a line at U+2028, which JSON leaves unescaped inside a string.
 */
export function driverWith(env: Record<string, string> = {}) {
  startDriver().stop(); // builds the binary
  const target = process.env.CARGO_TARGET_DIR ?? join(import.meta.dir, "..", "target");
  const child = spawn(join(target, "debug", "driver"), [], { env: { ...process.env, HOME: home, ...env }, stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<(line: string) => void> = [];
  let buffer = "";
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = (buffer + chunk).split("\n");
    buffer = lines.pop()!;
    for (const line of lines) waiting.shift()?.(line);
  });
  return {
    call(fn: string, ...args: unknown[]): Promise<Answer> {
      return new Promise((done) => {
        waiting.push((line) => done(JSON.parse(line)));
        child.stdin!.write(JSON.stringify({ fn, args }) + "\n");
      });
    },
    stop: () => child.kill(),
  };
}

export type Driver = ReturnType<typeof driverWith>;

/** One input, both sides, equal answers. Returns Bun's. */
export async function same(driver: Driver, fn: string, rustArgs: unknown[], run: () => unknown): Promise<Answer> {
  const expected = bunSide(run);
  const got = await driver.call(fn, ...rustArgs);
  expect({ fn, args: rustArgs, answer: stable(got) }).toEqual({ fn, args: rustArgs, answer: stable(expected) });
  return expected;
}

/** Deterministic noise, so a failure repeats. */
export function noise(seed: number) {
  let s = seed >>> 0 || 1;
  const next = () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s;
  };
  const pick = <T>(list: readonly T[]): T => list[next() % list.length]!;
  const text = (atoms: readonly string[], max = 12) => Array.from({ length: next() % max }, () => pick(atoms)).join("");
  return { next, pick, text };
}

export function cleanUp() {
  rmSync(root, { recursive: true, force: true });
}
