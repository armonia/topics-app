/** Talks to `src/bin/parity-capacity.rs`, for the parity test. Not a server. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const NAME = process.platform === "win32" ? "parity-capacity.exe" : "parity-capacity";
export const DRIVER = join(process.env.CARGO_TARGET_DIR ?? join(import.meta.dir, "target"), "debug", NAME);

export type Question = { ask: string } & Record<string, unknown>;

export function startDriver() {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --manifest-path native/server-capacity/Cargo.toml`);
  const child = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "inherit"] });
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
