/** Talks to `src/bin/parity_integrations.rs`: one JSON line in, one out. Not a server. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

export const DRIVER = process.env.TOPICS_INTEGRATIONS_DRIVER
  ?? join(import.meta.dir, "target/release", process.platform === "win32" ? "parity_integrations.exe" : "parity_integrations");

export function startDriver() {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-system-around/Cargo.toml`);
  const child = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<(line: string) => void> = [];
  createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.(line));
  return {
    async ask<T = any>(op: string, input: unknown): Promise<T> {
      const line = await new Promise<string>((done) => {
        waiting.push(done);
        child.stdin!.write(`${JSON.stringify({ op, input })}\n`);
      });
      const reply = JSON.parse(line) as { ok?: T; err?: string };
      if (reply.err !== undefined) throw new Error(reply.err);
      return reply.ok as T;
    },
    stop: () => void child.stdin!.end(),
  };
}
