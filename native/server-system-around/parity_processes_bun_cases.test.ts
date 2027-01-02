/**
 * The cases of the Bun server's own tests for area `processes`, recorded as data
 * one Bun test file at a time: what each test handed to the modules, what their
 * dependencies answered and what Bun answered. Rust must answer the same.
 *
 * The cases file keeps a sample of each operation per test file (the recording
 * had 22435 calls); answers over 1500 characters are kept as their sha256.
 *
 *   cargo build --manifest-path native/server-system-around/Cargo.toml --bin parity_processes
 *   bun test ./native/server-system-around/parity_processes_bun_cases.test.ts
 *
 * @covers RUSTSRV-01
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Case = { op: string; args: any; bun?: any; sha?: string; pick?: string; at?: number; db?: { schema: number; rows: Record<string, any[]> }; noted?: unknown[]; tar?: string; version?: string | null; installed?: boolean; mtimes?: (number | null)[] };

const { schemas, ...files } = JSON.parse(readFileSync(join(import.meta.dir, "parity_processes_bun_cases.cases.json"), "utf8")) as { schemas: string[][] } & Record<string, Case[]>;
const BIN = join(import.meta.dir, "target/debug/parity_processes");
const root = realpathSync(mkdtempSync(join(tmpdir(), "bun-cases-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const stable = (v: any): string => Array.isArray(v) ? `[${v.map(stable).join(",")}]` : v && typeof v === "object"
  ? `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}` : JSON.stringify(v);
const wellFormed = (_: string, v: unknown) => (typeof v === "string" ? v.toWellFormed() : v);
const plain = (v: unknown): any => JSON.parse(JSON.stringify(v ?? null), wellFormed);

/** What of Rust's answer the case holds. */
function picked(c: Case, rust: any): unknown {
  switch (c.pick) {
    case undefined: return rust;
    case "at0": case "at1": case "at2": case "at3": return rust[Number(c.pick.slice(2))];
    case "tasks": return rust.tasks[c.at!] ?? [];
    case "lost": return [...(rust.lost ?? [])].sort();
    case "exit": return rust && { exitCode: rust.exitCode };
    case "terminals": return c.bun && !("calls" in c.bun) ? { out: rust.out } : { out: rust.out, calls: rust.calls };
    default: return rust[c.pick];
  }
}

let born = 0;
const fresh = () => { const dir = join(root, `case${born++}`); mkdirSync(dir); return dir; };
const rowsOf = (path: string) => { const db = new Database(path); const rows = db.query("SELECT * FROM command_runs ORDER BY id").all(); db.close(); return rows; };

function database(c: Case): string {
  const path = join(fresh(), "db");
  const db = new Database(path);
  db.exec("PRAGMA foreign_keys = OFF");
  for (const sql of schemas[c.db!.schema]!) db.exec(sql);
  for (const [table, rows] of Object.entries(c.db!.rows)) {
    for (const row of rows) {
      const values = Object.values(row).map((v: any) => (v && typeof v === "object" && "b64" in v ? Buffer.from(v.b64, "base64") : v));
      db.query(`INSERT INTO ${table} (${Object.keys(row).join(",")}) VALUES (${values.map(() => "?").join(",")})`).run(...(values as any[]));
    }
  }
  db.close();
  return path;
}

/** The driver's question for a case, with the files it reads rebuilt here. */
function question(c: Case): { c: Case; op: string; args: any; answer: (rust: any) => unknown } {
  const same = (op: string, args: unknown) => ({ c, op, args, answer: (rust: any) => picked(c, rust) });
  if (c.op.startsWith("runs:")) {
    const path = database(c);
    if (c.op === "runs:alive") return { c, op: "aliveRuns", args: { db: path, noted: c.noted, id: c.args.id, now: c.args.when }, answer: () => rowsOf(path) };
    return { c, op: "runs", args: { db: path, steps: [c.args] }, answer: (rust) => ({ out: rust.out?.[0] ?? null, frames: rust.frames, rows: rowsOf(path) }) };
  }
  if (c.op === "lossesTape") return same(c.op, { ...c.args, db: database(c) });
  if (c.op === "uncommitted") {
    const dir = fresh();
    const tar = Bun.spawnSync(["tar", "-C", dir, "-xz"], { stdin: Buffer.from(c.tar!, "base64") });
    expect(tar.exitCode).toBe(0);
    c = JSON.parse(JSON.stringify(c).replaceAll("{{dir}}", dir));
    return same(c.op, c.args);
  }
  if (c.op === "pinnedBun") {
    const cwd = fresh(), pins = fresh();
    if (typeof c.version === "string") writeFileSync(join(cwd, ".bun-version"), c.version);
    if (c.installed) {
      mkdirSync(join(pins, c.version!.trim()), { recursive: true });
      writeFileSync(join(pins, c.version!.trim(), "bun"), "");
    }
    c = JSON.parse(JSON.stringify(c).replaceAll("{{cwd}}", cwd).replaceAll("{{pins}}", pins));
    return same(c.op, c.args);
  }
  if (c.op === "mtime") {
    const dir = fresh();
    c = JSON.parse(JSON.stringify(c).replaceAll("{{dir}}", dir));
    (c.args as string[]).forEach((path, i) => {
      const at = c.mtimes![i];
      if (at == null) return;
      writeFileSync(path, "");
      utimesSync(path, at / 1000, at / 1000);
    });
    return same(c.op, c.args);
  }
  return same(c.op, c.args);
}

describe("Bun's cases", () => {
  for (const [file, cases] of Object.entries(files)) {
    test(file, async () => {
      const asked = cases.map(question);
      const run = Bun.spawn([BIN], {
        stdin: new Blob([JSON.stringify(asked.map(({ op, args }) => ({ op, args })))]), stdout: "pipe", stderr: "pipe",
        env: { ...process.env, TZ: "Europe/Rome", HOME: root },
      });
      const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
      expect({ code, err: code === 0 ? "" : err.slice(-3000) }).toEqual({ code: 0, err: "" });
      const answers = JSON.parse(out) as any[];
      expect(answers.length).toBe(cases.length);
      const wrong: unknown[] = [];
      asked.forEach(({ c, answer }, i) => {
        const got = plain(answer(answers[i]));
        const holds = c.sha ? createHash("sha256").update(stable(got)).digest("hex") === c.sha : Bun.deepEquals(got, c.bun);
        if (!holds) wrong.push({ op: c.op, args: c.args, bun: c.sha ?? c.bun, rust: got });
      });
      expect({ total: wrong.length, wrong: wrong.slice(0, 3) }).toEqual({ total: 0, wrong: [] });
    }, 120_000);
  }
});
