/** Talks to `src/bin/driver_subagent.rs`, for the parity test. Not a server. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

export const DRIVER = process.env.TOPICS_SUBAGENT_DRIVER
  ?? join(import.meta.dir, "target/release", process.platform === "win32" ? "driver_subagent.exe" : "driver_subagent");

export interface Setup {
  db: string;
  transcripts: string;
  timings: { waitPollMs?: number; waitDeadlineMs?: number; spendWatchMs?: number };
  newest: Record<string, string>;
}

export function startDriver(setup: Setup) {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-native-agent/Cargo.toml --bin driver_subagent`);
  const child = spawn(DRIVER, [], { env: { PATH: process.env.PATH, TZ: "UTC" }, stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<(line: string) => void> = [];
  createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.(line));
  child.stdin!.write(`${JSON.stringify(setup)}\n`);
  return {
    ask: (op: string, args: unknown = {}) => new Promise<unknown>((done) => {
      waiting.push((line) => done(JSON.parse(line)));
      child.stdin!.write(`${JSON.stringify({ op, args })}\n`);
    }),
    stop: () => void child.stdin!.end(),
  };
}
