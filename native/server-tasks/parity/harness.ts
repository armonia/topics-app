/**
 * The two sides of a parity case: Bun's code in this process, Rust's through
 * `src/bin/driver.rs`, each on its own copy of one seeded database.
 *
 *   cargo build --release --manifest-path native/server-tasks/Cargo.toml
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
