/** Talks to `src/bin/driver.rs`, for the parity test. Not a server. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export const DRIVER = process.env.TOPICS_DB_DRIVER
  ?? join(import.meta.dir, "target/release", process.platform === "win32" ? "driver_db.exe" : "driver_db");

/** Lines cut at `\n` only: `readline` also cuts at U+2028, which JSON leaves bare. */
function onLines(stream: NodeJS.ReadableStream, line: (text: string) => void) {
  let rest = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    const parts = (rest + chunk).split("\n");
    rest = parts.pop()!;
    parts.forEach(line);
  });
}

export type Answer = { ok?: unknown; error?: string };

export function startDriver(onLog: (line: string) => void = () => {}) {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-db/Cargo.toml`);
  const child = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "pipe"] });
  const waiting: Array<{ done: (a: Answer) => void; fail: (e: Error) => void }> = [];
  onLines(child.stdout!, (line) => waiting.shift()?.done(JSON.parse(line) as Answer));
  onLines(child.stderr!, onLog);
  child.on("exit", (code, signal) => {
    for (const w of waiting.splice(0)) w.fail(new Error(`driver gone: ${code ?? signal}`));
  });

  return {
    ask(message: Record<string, unknown>): Promise<Answer> {
      return new Promise((done, fail) => {
        waiting.push({ done, fail });
        child.stdin!.write(`${JSON.stringify(message)}\n`);
      });
    },
    kill: () => void child.kill("SIGKILL"),
    stop: () => void child.stdin!.end(),
  };
}
