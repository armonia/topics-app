/** Talks to `src/bin/driver.rs`, for the parity tests. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export const DRIVER = process.env.TOPICS_CHAT_DRIVER
  ?? join(import.meta.dir, "../target/release", process.platform === "win32" ? "driver.exe" : "driver");

export function startDriver(env: Record<string, string | undefined> = process.env) {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-chat/Cargo.toml`);
  const child = spawn(DRIVER, [], { env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<(line: string) => void> = [];
  // Lines end at "\n" only: `readline` also splits at U+2028 and U+2029, which a
  // piece of an answer may hold and JSON leaves unescaped.
  let pending = "";
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop()!;
    for (const line of lines) waiting.shift()?.(line);
  });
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
