/** Talks to `src/bin/driver.rs`, for the parity tests. Not a server. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const DRIVER = process.env.TOPICS_PROMPT_DRIVER
  ?? join(import.meta.dir, "../target/release", process.platform === "win32" ? "driver.exe" : "driver");

export type Answer = { ok: any } | { error: string };

export function startDriver(env: Record<string, string | undefined> = process.env) {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-prompt/Cargo.toml`);
  const child = spawn(DRIVER, [], { env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<(line: string) => void> = [];
  createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.(line));
  return {
    ask(area: string, op: string, args: unknown): Promise<Answer> {
      return new Promise<string>((done) => {
        waiting.push(done);
        child.stdin!.write(`${JSON.stringify({ area, op, args })}\n`);
      }).then((line) => JSON.parse(line) as Answer);
    },
    stop() {
      child.kill();
    },
  };
}
