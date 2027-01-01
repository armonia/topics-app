/**
 * The second half of the `ci` group (the phase of the board, the watch of main,
 * the pictures of a card, the waits for a pull request, the rerun of an empty CI)
 * in Rust, held to what it did while every answer was equal to Bun's on the same
 * inputs.
 *
 * `ci-phase.cases.json` holds one tape (brotli, so that the boards they share are
 * kept once). For each test it has the calls of `driver_ci` made during that
 * comparison: its arguments, the files and the
 * database it found, every question Rust asked its host with the answer and what
 * answering changed (`ci-tape.ts`). Replayed, Rust must ask the same questions,
 * write the same rows and files and answer the same. The times of a tape move
 * with the clock: an instant taken then is read as the same distance from now.
 * The generated blocks are sampled: 100 of the 400 seeded cards, at most 600
 * calls of a test elsewhere.
 *
 *   cargo build --no-default-features --features ci --bin driver_ci   (in native/server-review)
 *   bun test native/server-review/parity/ci-phase.test.ts
 *
 * The specs a touched file selects are compared live, with `scripts/check-e2e-touched`.
 * GitHub is always a fake: scripts in the PATH, or recorded answers.
 *
 * @covers RUSTSRV-01
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { selectSpecs } from "../../../scripts/check-e2e-touched";
import { recordedCases } from "../../recorded";
import { fakeTools, normalize, seeded, startDriver, type Answer, type Remote } from "./ci-support";
import { apply, diff, downloadDir, listing, plant, stateOf, type State } from "./ci-tape";

type Json = any;
const REPO = join(import.meta.dir, "../../..");
const cases = recordedCases(import.meta.path);
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "ci-phase-replay-")));
const unpack = (packed: string): Json => JSON.parse(brotliDecompressSync(Buffer.from(packed, "base64")).toString("utf8"));
const local = (value: Json): Json => JSON.parse(JSON.stringify(value).replaceAll("{{tmp}}", scratch).replaceAll("{{repo}}", REPO));

const names = cases.take<string[]>("tests");
const { schemas, tests: tapedCalls } = unpack(cases.take<string>("tape"));
const tools = fakeTools();
const taped = local(cases.take<string>("tools"));
/** Where the tape's fake `gh` and `git` are planted: the driver finds them first on its PATH. */
const toolsRoot: string = taped || tools.root;
Object.assign(process.env, { TOPICS_GITHUB_RATE: "1000", TOPICS_GITHUB_BURST: "1000", GH_CONFIG_DIR: join(toolsRoot, "gh-config"), TOPICS_AUTOMATION_GATE: "" });
delete process.env.TOPICS_GITHUB_BULK_REMOTE;
delete process.env.TOPICS_GITHUB_QUEUE_MAX;
const driver = startDriver({ ...process.env, PATH: `${join(toolsRoot, "bin")}:${process.env.PATH}` });
afterAll(() => {
  driver.stop();
  tools.remove();
  rmSync(scratch, { recursive: true, force: true });
});

// ── the clock ───────────────────────────────────────────────────────────────

const DAY = 24 * 60 * 60_000;
const INSTANT = /\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(\.\d+)?Z?/g;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
/** A day with no time of day next to it. */
const DATE_ALONE = /\d{4}-\d\d-\d\d(?![T\d-]| \d\d:)/g;
/** The day in the key of the quarantine alarm is the day of the run. */
const ALARM_DAY = /(ci-quarantine-alarm:[\w-]+:)\d{4}-\d\d-\d\d/g;
const millis = (text: string) => Date.parse(`${text.replace(" ", "T").replace(/Z$/, "")}Z`);

/**
 * Every instant within `span` of `at` moved by `by`, in text, in seconds or in
 * milliseconds. A phase call runs on the clock of the run and ages its rows by
 * months (a quarantine counts its days); the other calls carry clocks of their
 * own, set days away from the run, and only what is next to it moves.
 */
function moved(value: Json, at: number, by: number, span: number): Json {
  if (typeof value === "string") {
    // A day written alone goes by as many days as the calendar turned since the tape.
    const days = Math.floor((at + by) / DAY) - Math.floor(at / DAY);
    const dated = value.replace(DATE_ALONE, (text) => (Math.abs(millis(`${text} 00:00:00`) - at) > span ? text : new Date(millis(`${text} 00:00:00`) + days * DAY).toISOString().slice(0, 10)));
    return dated.replace(INSTANT, (text) => {
      const then = millis(text);
      if (Math.abs(then - at) > span) return text;
      let out = new Date(then + by).toISOString();
      if (!text.includes(".")) out = out.replace(/\.\d+Z$/, "Z");
      if (!text.endsWith("Z")) out = out.slice(0, -1);
      return text.includes(" ") ? out.replace("T", " ") : out;
    });
  }
  if (typeof value === "number") {
    if (Math.abs(value - at) <= span) return value + by;
    if (Math.abs(value * 1000 - at) <= span) return value + Math.round(by / 1000);
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => moved(v, at, by, span));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, moved(v, at, by, span)]));
  return value;
}

/** `got`, with the ids Rust made up and the clock it read for itself replaced by the tape's. */
function asTaped(got: Json, want: Json): Json {
  if (typeof got === "string" && typeof want === "string") {
    if (got === want) return got;
    const blank = (s: string) => s.replace(UUID, "<id>").replace(INSTANT, "<at>").replace(ALARM_DAY, "$1<day>");
    if (blank(got) !== blank(want)) return got;
    const [a, b] = [got.match(INSTANT) ?? [], want.match(INSTANT) ?? []];
    return a.every((text, i) => Math.abs(millis(text) - millis(b[i]!)) < 600_000) ? want : got;
  }
  if (typeof got === "number" && typeof want === "number" && got > 1e9) {
    return Math.abs(got - want) < (got > 1e11 ? 600_000 : 600) ? want : got;
  }
  if (Array.isArray(got) && Array.isArray(want)) return got.map((v, i) => asTaped(v, want[i]));
  if (got && want && typeof got === "object" && typeof want === "object") {
    return Object.fromEntries(Object.entries(got).map(([k, v]) => [k, asTaped(v, (want as Json)[k])]));
  }
  return got;
}
const alike = (got: Json, want: Json) => asTaped(normalize(got), normalize(want));
const held = (got: Json, want: Json) => expect(alike(got, want)).toEqual(normalize(want));
/** The download folder is a new temporary one each time. */
const anyFolder = (args: Json[]) => {
  const dir = downloadDir(args);
  return dir ? JSON.parse(JSON.stringify(args).replaceAll(JSON.stringify(dir).slice(1, -1), "<download>")) : args;
};

// ── one taped call ──────────────────────────────────────────────────────────

async function replay(kept: Json, where: string): Promise<void> {
  const { at } = kept;
  const call = moved(local(kept), at, Date.now() - at, kept.method === "world" ? 100 * DAY : 2 * DAY);
  if (call.schema !== undefined) call.schema = local(schemas[kept.schema]);
  for (const [path, tree] of Object.entries(call.files as Json)) plant(path, tree as never);
  if (call.tools) rmSync(join(call.tools, "ctl/log"), { recursive: true, force: true }), mkdirSync(join(call.tools, "ctl/log"), { recursive: true });

  let db: Database | null = null;
  let schema = call.schema;
  let state: State = call.rows ?? {};
  if (schema) {
    plant(call.dbFile, [{ path: "", text: "" }]);
    for (const extra of ["-wal", "-shm"]) rmSync(`${call.dbFile}${extra}`, { force: true });
    db = new Database(call.dbFile);
    db.run("PRAGMA journal_mode = WAL");
    db.run("PRAGMA busy_timeout = 10000");
    db.run("PRAGMA foreign_keys = OFF");
    for (const sql of schema.sql) if (!/^CREATE\s+TRIGGER/i.test(sql)) db.run(sql);
    apply(db, schema, {}, state);
    for (const sql of schema.sql) if (/^CREATE\s+TRIGGER/i.test(sql)) db.run(sql);
  }
  const now = () => (db ? stateOf(db, schema) : {});

  const waiting: Json[] = [...call.asks];
  const wrong: Json[] = [];
  const events: Json[] = [];
  const remote: Remote = {
    async ask(method, args): Promise<Answer> {
      const same = (a: Json) => a.method === method && Bun.deepEquals(alike(anyFolder(args), anyFolder(a.args)), normalize(anyFolder(a.args)));
      const i = waiting.findIndex(same);
      if (i < 0) {
        wrong.push({ asked: method, args, instead: waiting.find((a) => a.method === method)?.args ?? waiting[0]?.method });
        return { error: "replay: not on the tape" };
      }
      const [entry] = waiting.splice(i, 1);
      if (db) {
        const seen = now();
        const wrote = diff(state, seen);
        if (!Bun.deepEquals(alike(wrote, entry.wrote), normalize(entry.wrote))) wrong.push({ before: method, wrote, taped: entry.wrote });
        // A trigger the host added comes after its rows.
        const columns = schema;
        apply(db, columns, seen, entry.effect);
        for (const sql of entry.added ?? []) db.run(sql);
        if (entry.added) schema = { ...columns, sql: [...columns.sql, ...entry.added] };
        state = now();
      }
      const dir = downloadDir(args);
      if (dir && entry.download) plant(dir, entry.download);
      for (const [path, tree] of Object.entries((entry.files ?? {}) as Json)) plant(path, tree as never);
      return entry.answer;
    },
    event: (name, args) => { events.push([name, args]); },
  };

  let result: Json;
  try { result = { ok: (await driver.call(call.method, call.args, remote)) ?? null }; }
  catch (e) { result = { error: (e as Error).message }; }

  expect({ where, wrong: wrong.slice(0, 3) }).toEqual({ where, wrong: [] });
  expect({ where, unasked: waiting.map((a) => a.method) }).toEqual({ where, unasked: [] });
  held({ where, result }, { where, result: call.result });
  held({ where, events }, { where, events: call.events });
  if (db) {
    held({ where, wrote: diff(state, now()) }, { where, wrote: call.wrote });
    db.close();
  }
  for (const [path, left] of Object.entries(call.left as Json)) expect({ where, path, left: listing(path) }).toEqual({ where, path, left: left as never });
  if (call.argv) held({ where, argv: noFolder(toolsCalls(call.tools)) }, { where, argv: noFolder(call.argv) });
}

/** What the planted `gh` and `git` were run with, without the folder they ran in. */
const toolsCalls = (root: string): string[][] => readdirSync(join(root, "ctl/log")).sort()
  .map((f) => readFileSync(join(root, "ctl/log", f), "utf8").split("\0").slice(0, -1).filter((_, i) => i !== 1))
  // The tape is Bun's: Rust also asks which branch the repository works on (LAND-23).
  .filter((argv) => !argv.join(" ").endsWith("config --get topics.mainBranch"));
/** The download folder is a new temporary one each time. */
const noFolder = (argvs: string[][]) => argvs.map((argv) => argv.map((a, i) => (argv[i - 1] === "-D" ? "<dir>" : a)));

// ── the tests, as they were taped ───────────────────────────────────────────

const blocks = Map.groupBy(names, (name) => name.split(" > ").slice(0, -1).join(" > "));
for (const [block, tests] of blocks) {
  describe(block, () => {
    for (const name of tests) {
      test(name.slice(block.length + 3), async () => {
        const calls: Json[] = tapedCalls[name];
        for (const [i, call] of calls.entries()) await replay(call, `#${i} ${call.method}`);
      }, 300_000);
    }
  });
}

/** The choice Bun's `ci-card-evidence` made: the one of the e2e gate, over the specs of the checkout. */
function relatedSpecs(cwd: string, touched: string[]) {
  const dir = join(cwd, "tests/e2e");
  const all = readdirSync(dir).filter((n) => n.endsWith(".spec.ts")).map((n) => ({ file: `tests/e2e/${n}`, text: readFileSync(join(dir, n), "utf8") }));
  const text = new Map(all.map((s) => [s.file, s.text]));
  return selectSpecs([...touched], all, (f) => readFileSync(join(cwd, f), "utf8")).map((p) => ({ file: p.file, text: text.get(p.file) ?? "", rank: p.rank }));
}

// The real suite and the real sources: what each file of the client and the shared code selects.
test("relatedSpecs: this repository, file by file and 60 generated branches", async () => {
  const r = seeded(23);
  const files = ["client/src", "shared", "relay", "cli", "tests/e2e"]
    .flatMap((root) => (readdirSync(join(REPO, root), { recursive: true }) as string[]).map((f) => `${root}/${f}`))
    .filter((f) => /\.tsx?$/.test(f) && !f.includes("node_modules")).sort();
  expect(files.length).toBeGreaterThan(500);
  const check = async (touched: string[]) => {
    const slim = (specs: Array<{ file: string; text: string; rank: number }>) => specs.map((s) => ({ file: s.file, rank: s.rank, text: s.text.length }));
    expect({ touched, specs: slim((await driver.call("relatedSpecs", { cwd: REPO, touched })) as never) }).toEqual({ touched, specs: slim(relatedSpecs(REPO, touched)) });
  };
  for (let i = 0; i < 60; i++) await check(Array.from({ length: 1 + r.int(30) }, () => r.pick(files)));
  for (let i = 0; i < 150; i++) await check([r.pick(files)]);
  await check(["client/src/gone.tsx", "tests/e2e/gone.spec.ts"]);
}, 300_000);
