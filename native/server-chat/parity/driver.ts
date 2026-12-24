/** Talks to `src/bin/driver.rs`, for the parity tests. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

export const DRIVER = process.env.TOPICS_CHAT_DRIVER
  ?? join(import.meta.dir, "../target/release", process.platform === "win32" ? "driver.exe" : "driver");

export function startDriver(env: Record<string, string | undefined> = process.env) {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-chat/Cargo.toml`);
  const child = spawn(DRIVER, [], { env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<(line: string) => void> = [];
  createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.(line));
  return {
    /** Rejects with the message of the error the operation answered. */
    async call<T = any>(op: string, args: unknown = {}): Promise<T> {
      const line = await new Promise<string>((done) => {
        waiting.push(done);
        child.stdin!.write(`${JSON.stringify({ op, args })}\n`);
      });
      const reply = JSON.parse(line) as { ok?: T; error?: string };
      if (reply.error !== undefined) throw new Error(reply.error);
      return reply.ok as T;
    },
    stop: () => void child.stdin!.end(),
  };
}
