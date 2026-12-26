/** Talks to `src/bin/primary_driver.rs`, for the parity test. Not a server. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const binary = (profile: string) =>
  join(import.meta.dir, "../target", profile, process.platform === "win32" ? "primary_driver.exe" : "primary_driver");

export const DRIVER = process.env.TOPICS_PRIMARY_DRIVER ?? (existsSync(binary("release")) ? binary("release") : binary("debug"));

export function startDriver() {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --manifest-path native/server-fleet/Cargo.toml`);
  const child = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<(line: string) => void> = [];
  createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.(line));
  return {
    ask<T = any>(message: Record<string, unknown>): Promise<T> {
      return new Promise((done) => {
        waiting.push((line) => done(JSON.parse(line) as T));
        child.stdin!.write(`${JSON.stringify(message)}\n`);
      });
    },
    /** Closes the input and waits: no driver is left behind. */
    stop(): Promise<void> {
      return new Promise((done) => {
        child.once("exit", () => done());
        child.stdin!.end();
      });
    },
  };
}
