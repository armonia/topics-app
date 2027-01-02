/** What the g5 parity tests share: seeded noise, database copies, comparison. */
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { recordedCases } from "../../recorded";
import { startDriver, type Answer } from "./harness";

export const REPO = resolve(import.meta.dir, "../../..");

/** Never the real home: every path of a test lives under this folder. */
export const root = realpathSync(mkdtempSync(join(tmpdir(), "g5-parity-")));
export const home = join(root, "home");
mkdirSync(home, { recursive: true });
process.env.HOME = home;

/** Names for what is born with this run's folder: the folder itself, and the ids derived from it. */
export const places: Record<string, string> = { root };
/** What Bun answered, in `g5.cases.json`. */
export const recorded = recordedCases(join(import.meta.dir, "g5.test.ts"), places);
const hidden = (value: unknown) => Object.entries(places).sort((a, b) => b[1].length - a[1].length)
  .reduce((text, [name, place]) => text.replaceAll(place, `{{${name}}}`), JSON.stringify(value ?? null));
/** A key of a case: the inputs, without this run's folder and the number of the database copy. */
export const keyOf = (value: unknown) => String(Bun.hash(hidden(value).replace(/seed-\d+\.db/g, "seed.db")));

let template = "";
let copies = 0;

const MIGRATE = join(REPO, "native/server-db/target/release/driver_db");

/** A database with the real schema, built once by the Rust migrations (`native/server-db`). */
export function fixtureTemplate(): string {
  if (template) return template;
  if (!existsSync(MIGRATE)) throw new Error(`no driver at ${MIGRATE}: cargo build --release --manifest-path native/server-db/Cargo.toml --bin driver_db`);
  const built = join(root, "schema.db");
  const run = spawnSync(MIGRATE, [], { input: `${JSON.stringify({ op: "migrate", db: built, dir: null })}\n`, encoding: "utf8" });
  if (run.status !== 0 || !existsSync(built)) throw new Error(`the migrations did not run: ${run.stdout}${run.stderr}`);
  template = join(root, "template.db");
  const db = new Database(built);
  db.run(`VACUUM INTO '${template}'`);
  db.close();
  return template;
}

/** A seeded copy of the fixture for Rust to work on. */
export function pair(seed: (db: Database) => void = () => {}) {
  const source = join(root, `seed-${++copies}.db`);
  copyFileSync(fixtureTemplate(), source);
  const db = new Database(source);
  db.run("PRAGMA journal_mode = DELETE");
  seed(db);
  db.close();
  const rustPath = `${source}.rust`;
  copyFileSync(source, rustPath);
  return { rustPath };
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
      // SQLite's own `datetime('now')`, in UTC.
      .replace(/\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/g, (t) => {
        const ms = Date.parse(`${t.replace(" ", "T")}Z`);
        return ms >= started - 1000 && ms <= Date.now() + 1000 ? "<now>" : t;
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

/** The harness's driver in the home the tests own. */
export function driverWith(env: Record<string, string> = {}) {
  return startDriver({ HOME: home, ...env });
}

export type Driver = ReturnType<typeof driverWith>;

const ordered = (_key: string, v: unknown) =>
  v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v;
/** A long answer is kept as its hash. */
const compact = (value: unknown): unknown =>
  hidden(value).length > 200 ? { hash: keyOf(JSON.parse(JSON.stringify(value, ordered))) } : value;

/** One input into Rust, the answer Bun gave. */
export async function same(driver: Driver, fn: string, rustArgs: unknown[]): Promise<Answer> {
  const want = recorded.take(`${fn} ${keyOf(rustArgs)}`);
  const got = await driver.call(fn, ...rustArgs);
  const answer = stable(got);
  expect({ fn, args: rustArgs, answer, kept: compact(answer) }).toEqual({ fn, args: rustArgs, answer, kept: want });
  return got;
}

/** The same for a list of folders: a disk gives them in an order of its own, on both servers. */
export async function sameFolders(driver: Driver, fn: string, rustArgs: unknown[]) {
  const sorted = (answer: Answer) => ({ ...answer, ok: [...((answer as { ok?: string[] }).ok ?? [])].sort() });
  const want = recorded.take<Answer>(`${fn} ${keyOf(rustArgs)}`);
  expect({ fn, args: rustArgs, answer: sorted(await driver.call(fn, ...rustArgs)) }).toEqual({ fn, args: rustArgs, answer: sorted(want) });
}

/** The rows Rust left are the ones Bun left in its copy. */
export function sameRows(p: { rustPath: string }, tables: string[]) {
  expect(dump(p.rustPath, tables)).toEqual(recorded.take(`rows ${tables.join(",")}`));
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
