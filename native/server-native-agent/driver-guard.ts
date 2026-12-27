/** Talks to `src/bin/driver_guard.rs`, for the parity test. Not a server. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

export const DRIVER = process.env.TOPICS_GUARD_DRIVER
  ?? join(import.meta.dir, "target/release", process.platform === "win32" ? "driver_guard.exe" : "driver_guard");

export function startDriver() {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-native-agent/Cargo.toml`);
  let child = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<{ done: (line: string) => void; fail: (e: Error) => void }> = [];
  createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.done(line));
  child.on("exit", (code, signal) => { for (const w of waiting.splice(0)) w.fail(new Error(`driver exited: ${code} ${signal}`)); });
  return {
    ask<T = unknown>(message: unknown): Promise<T> {
      return new Promise<string>((done, fail) => {
        waiting.push({ done, fail });
        child.stdin!.write(`${JSON.stringify(message)}\n`);
      }).then((line) => JSON.parse(line) as T);
    },
    stop: () => void child.stdin!.end(),
  };
}
