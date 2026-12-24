/** Talks to `src/bin/driver.rs`, for the parity test. Not a server. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export const DRIVER = process.env.TOPICS_FREE_ROUTER_DRIVER
  ?? join(import.meta.dir, "target/release", process.platform === "win32" ? "driver.exe" : "driver");

export function startDriver() {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-free-router/Cargo.toml`);
  // The fake endpoints are local: no proxy may sit between them and the driver.
  const env = { ...process.env, NO_PROXY: "127.0.0.1,localhost,.invalid", no_proxy: "127.0.0.1,localhost,.invalid" };
  const child = spawn(DRIVER, [], { env, stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<{ done: (line: string) => void; fail: (err: Error) => void }> = [];
  // Split on "\n" alone: `readline` also breaks on U+2028, which JSON leaves raw.
  let pending = "";
  child.stdout!.setEncoding("utf8").on("data", (data: string) => {
    const lines = (pending + data).split("\n");
    pending = lines.pop()!;
    for (const line of lines) waiting.shift()?.done(line);
  });
  child.on("exit", (code) => { for (const w of waiting.splice(0)) w.fail(new Error(`driver exited ${code}`)); });

  return {
    async ask(command: Record<string, unknown>): Promise<unknown> {
      const line = await new Promise<string>((done, fail) => {
        waiting.push({ done, fail });
        child.stdin!.write(`${JSON.stringify(command)}\n`);
      });
      return JSON.parse(line);
    },
    stop: () => void child.stdin!.end(),
  };
}
