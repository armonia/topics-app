/** Talks to `src/bin/parity-capacity.rs`, or to a sibling of it, for the parity tests. Not a server. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const TARGET = join(process.env.CARGO_TARGET_DIR ?? join(import.meta.dir, "target"), "debug");

export type Question = { ask: string } & Record<string, unknown>;

export function startDriver(name = "parity-capacity") {
  const path = join(TARGET, process.platform === "win32" ? `${name}.exe` : name);
  if (!existsSync(path)) throw new Error(`no driver at ${path}: cargo build --manifest-path native/server-capacity/Cargo.toml`);
  const child = spawn(path, [], { stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<(line: string) => void> = [];
  createInterface({ input: child.stdout }).on("line", (line) => waiting.shift()?.(line));
  child.on("exit", (code) => {
    for (const done of waiting.splice(0)) done(JSON.stringify({ error: `driver ended with ${code}` }));
  });

  return {
    /** The answer, or `{ error }` when the question failed. */
    ask: (question: Question) => new Promise<unknown>((done) => {
      waiting.push((line) => {
        const reply = JSON.parse(line) as { value?: unknown; error?: string };
        done(reply.error === undefined ? reply.value : { error: reply.error });
      });
      child.stdin.write(`${JSON.stringify(question, (_, v) => (typeof v === "number" && !Number.isFinite(v) ? String(v) : v))}\n`);
    }),
    stop: () => void child.stdin.end(),
  };
}
