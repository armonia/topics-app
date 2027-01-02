/** Talks to `src/bin/driver.rs`, for the parity tests. Not a server. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

export const DRIVER = process.env.TOPICS_WORKTREES_DRIVER
  ?? join(import.meta.dir, "target/release", process.platform === "win32" ? "driver_worktrees.exe" : "driver_worktrees");

export function startDriver(env: Record<string, string | undefined> = process.env) {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-worktrees/Cargo.toml`);
  const child = spawn(DRIVER, [], { env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<(line: string) => void> = [];
  createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.(line));
  return {
    call<T = unknown>(fn: string, args: unknown = {}): Promise<T> {
      return new Promise((resolve) => {
        waiting.push((line) => resolve(JSON.parse(line) as T));
        child.stdin!.write(`${JSON.stringify({ fn, args })}\n`);
      });
    },
    stop() {
      child.kill();
    },
  };
}
