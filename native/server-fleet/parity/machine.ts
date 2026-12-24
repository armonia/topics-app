/** The driver of `src/bin/machine_driver.rs` and the recorded outputs the parity test feeds both sides. */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const DRIVER = process.env.TOPICS_MACHINE_DRIVER
  ?? join(import.meta.dir, "../target/release", process.platform === "win32" ? "machine_driver.exe" : "machine_driver");

export function startDriver() {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-fleet/Cargo.toml`);
  const child = spawn(DRIVER, [], { env: process.env, stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<(line: string) => void> = [];
  createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.(line));
  return {
    ask<T = any>(fn: string, args: unknown): Promise<T> {
      return new Promise((done) => {
        waiting.push((line) => done(JSON.parse(line) as T));
        child.stdin!.write(`${JSON.stringify({ fn, args })}\n`);
      });
    },
    stop: () => new Promise<number | null>((done) => {
      child.once("exit", done);
      child.stdin!.end();
    }),
  };
}

/** The template literals of Bun's test: output recorded on real machines. */
export function recorded(): Record<string, string> {
  const source = readFileSync(join(import.meta.dir, "../../../server/lib/machine-security.test.ts"), "utf8");
  const out: Record<string, string> = {};
  for (const m of source.matchAll(/^const ([A-Z][A-Z0-9_]*) = (`(?:[^`\\]|\\.)*`);$/gm)) out[m[1]!] = new Function(`return ${m[2]}`)() as string;
  return out;
}

/** A small seeded generator, so a failing combination can be run again. */
export function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
