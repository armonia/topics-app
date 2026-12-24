/** Talks to `src/bin/driver.rs` for the parity tests. Not a server. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export const DRIVER = process.env.TOPICS_METERING_DRIVER
  ?? join(import.meta.dir, "target/release", process.platform === "win32" ? "driver.exe" : "driver");

export function startDriver(env: Record<string, string | undefined> = process.env) {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-metering/Cargo.toml`);
  const child = spawn(DRIVER, [], { env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<(line: string) => void> = [];
  // Split on "\n" only: `readline` also breaks on U+2028 and U+2029, which JSON leaves raw.
  let buffered = "";
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    buffered += chunk;
    for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
      waiting.shift()?.(buffered.slice(0, end));
      buffered = buffered.slice(end + 1);
    }
  });
  return {
    async call<T = unknown>(op: string, args: unknown = null): Promise<T> {
      const line = await new Promise<string>((done) => {
        waiting.push(done);
        child.stdin!.write(`${JSON.stringify({ op, args })}\n`);
      });
      const reply = JSON.parse(line) as { ok?: T; unknown?: string; invalid?: string };
      if (!("ok" in reply)) throw new Error(`driver refused ${op}: ${line}`);
      return reply.ok as T;
    },
    stop: () => void child.stdin!.end(),
  };
}
