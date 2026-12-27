/** Talks to `src/bin/driver.rs`, for the parity tests. Not a server. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

export const DRIVER = process.env.TOPICS_ATTENTION_DRIVER
  ?? join(import.meta.dir, "../target/release", process.platform === "win32" ? "driver.exe" : "driver");

export type Answer = { ok: unknown } | { err: string };

export function startDriver(env: Record<string, string | undefined> = process.env) {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-attention/Cargo.toml`);
  const child = spawn(DRIVER, [], { env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<(line: string) => void> = [];
  createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.(line));
  return {
    ask(op: string, input: unknown): Promise<Answer> {
      return new Promise((done) => {
        waiting.push((line) => done(JSON.parse(line) as Answer));
        child.stdin!.write(`${JSON.stringify({ op, input })}\n`);
      });
    },
    stop: () => void child.stdin!.end(),
  };
}

/** What Bun answered, in the shape the driver answers: a throw is `{err: message}`. */
export function bunAnswer(run: () => unknown): Answer {
  try {
    return { ok: JSON.parse(JSON.stringify(run() ?? null)) };
  } catch (error) {
    return { err: error instanceof Error ? error.message : String(error) };
  }
}
