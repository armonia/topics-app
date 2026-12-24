/** Talks to `src/bin/driver/main.rs`, for the parity tests. Not a server. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

export const DRIVER = process.env.TOPICS_CHAT_AROUND_DRIVER
  ?? join(process.env.CARGO_TARGET_DIR ?? join(import.meta.dir, "target"), "release", process.platform === "win32" ? "driver.exe" : "driver");

export type Answer = { ok?: unknown; err?: string };

export function startDriver(env: Record<string, string | undefined> = process.env) {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-chat-around/Cargo.toml`);
  const child = spawn(DRIVER, [], { env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<(line: string) => void> = [];
  createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.(line));
  return {
    ask(g: string, fn: string, ...args: unknown[]): Promise<Answer> {
      return new Promise((done) => {
        waiting.push((line) => done(JSON.parse(line) as Answer));
        child.stdin!.write(`${JSON.stringify({ g, fn, args })}\n`);
      });
    },
    stop: () => void child.stdin!.end(),
  };
}
