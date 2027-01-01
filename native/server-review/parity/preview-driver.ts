/** The pipe that talks to `src/bin/driver_preview.rs`. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const DRIVER = process.env.TOPICS_PREVIEW_DRIVER
  ?? join(import.meta.dir, "../target/debug", process.platform === "win32" ? "driver_preview.exe" : "driver_preview");

export function startDriver() {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --no-default-features --features preview`);
  const child = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<{ done: (line: string) => void; failed: (error: Error) => void }> = [];
  createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.done(line));
  child.on("exit", (code) => { for (const w of waiting.splice(0)) w.failed(new Error(`driver exited ${code}`)); });
  return {
    ask(ask: string, input: unknown): Promise<any> {
      return new Promise<string>((done, failed) => {
        waiting.push({ done, failed });
        child.stdin!.write(`${JSON.stringify({ ask, input })}\n`);
      }).then((line) => JSON.parse(line));
    },
    stop: () => void child.stdin!.end(),
  };
}
