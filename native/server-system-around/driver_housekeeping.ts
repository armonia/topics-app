/** Talks to `src/bin/parity_housekeeping.rs`, for the parity test. Not a server. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const binary = process.platform === "win32" ? "parity_housekeeping.exe" : "parity_housekeeping";
export const DRIVER = process.env.TOPICS_HOUSEKEEPING_DRIVER ?? join(import.meta.dir, "target/debug", binary);

export function startDriver(env: Record<string, string | undefined> = process.env) {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --manifest-path native/server-system-around/Cargo.toml`);
  const child = spawn(DRIVER, [], { env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<(line: string) => void> = [];
  createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.(line));
  return {
    /** The reply of one operation; throws what the library answered as an error. */
    async call<T = any>(op: string, args: Record<string, unknown> = {}): Promise<T> {
      const line = await new Promise<string>((done) => {
        waiting.push(done);
        child.stdin!.write(`${JSON.stringify({ op, args })}\n`);
      });
      const reply = JSON.parse(line) as { ok?: T; err?: string };
      if (reply.err !== undefined) throw new Error(reply.err);
      return reply.ok as T;
    },
    stop: () => void child.stdin!.end(),
  };
}
