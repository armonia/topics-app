/** Talks to `src/bin/driver.rs`, for the parity test. Not a server. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

export const DRIVER = process.env.TOPICS_VOICE_DRIVER
  ?? join(import.meta.dir, "target/release", process.platform === "win32" ? "driver.exe" : "driver");

export function startDriver(scratch: string) {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-voice-call/Cargo.toml`);
  const child = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<{ done(line: string): void; fail(e: Error): void }> = [];
  createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.done(line));
  child.on("exit", (code) => waiting.splice(0).forEach((w) => w.fail(new Error(`the driver exited ${code}`))));
  const ask = (message: Record<string, unknown>) => new Promise<any>((done, fail) => {
    waiting.push({ done: (line) => done(JSON.parse(line)), fail });
    child.stdin!.write(`${JSON.stringify({ scratch, ...message })}\n`);
  });
  return {
    run: (fn: string, args: unknown[]) => ask({ fn, args }),
    call: (tape: unknown) => ask({ call: tape }),
    bridge: (tape: unknown) => ask({ bridge: tape }),
    session: (script: unknown) => ask({ session: script }),
    stop: () => void child.stdin!.end(),
  };
}
