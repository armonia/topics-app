/** Talks to `src/bin/driver/main.rs`, for the parity tests. Not a server. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export const DRIVER = process.env.TOPICS_CHAT_AROUND_DRIVER
  ?? join(process.env.CARGO_TARGET_DIR ?? join(import.meta.dir, "target"), "release", process.platform === "win32" ? "driver.exe" : "driver");

export type Answer = { ok?: unknown; err?: string };

export function startDriver(env: Record<string, string | undefined> = process.env) {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-chat-around/Cargo.toml`);
  const child = spawn(DRIVER, [], { env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<(line: string) => void> = [];
  // Split on "\n" only: `readline` also splits on U+2028 and U+2029, which JSON leaves raw.
  let pending = "";
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop()!;
    for (const line of lines) waiting.shift()?.(line);
  });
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
