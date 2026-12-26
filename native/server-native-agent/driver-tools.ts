/** Talks to `src/bin/driver_tools.rs`, for the parity test. Not a server. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export const DRIVER = process.env.TOPICS_TOOLS_DRIVER
  ?? join(import.meta.dir, "target/release", process.platform === "win32" ? "driver_tools.exe" : "driver_tools");

export function startToolsDriver(env: Record<string, string | undefined> = process.env) {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-native-agent/Cargo.toml`);
  const child = spawn(DRIVER, [], { env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<(line: string) => void> = [];
  // Split on "\n" only: `readline` also splits on U+2028, which JSON leaves unescaped.
  let pending = "";
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop()!;
    for (const line of lines) waiting.shift()?.(line);
  });
  return {
    // Answers come back in the order of the requests.
    ask: <T = any>(message: Record<string, unknown>) => new Promise<T>((done) => {
      waiting.push((line) => done(JSON.parse(line) as T));
      child.stdin!.write(`${JSON.stringify(message)}\n`);
    }),
    stop: () => void child.stdin!.end(),
  };
}
