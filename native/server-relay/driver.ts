/** Talks to `src/bin/driver.rs`, for the parity test. Not a server. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export const DRIVER = process.env.TOPICS_RELAY_DRIVER
  ?? join(import.meta.dir, "target/release", process.platform === "win32" ? "driver.exe" : "driver");

export function startDriver() {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-relay/Cargo.toml`);
  const child = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<(line: string) => void> = [];
  // Split on "\n" only: `readline` also breaks on U+2028, which JSON leaves bare.
  let rest = "";
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop()!;
    for (const line of lines) waiting.shift()?.(line);
  });
  return {
    ask<T = unknown>(fn: string, args: Record<string, unknown> = {}): Promise<T> {
      return new Promise((done) => {
        waiting.push((line) => done(JSON.parse(line) as T));
        child.stdin!.write(`${JSON.stringify({ fn, ...args })}\n`);
      });
    },
    stop: () => void child.stdin!.end(),
  };
}
