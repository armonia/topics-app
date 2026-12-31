/**
 * The driver of the parity test of area `security`: `ask(op, args)` asks the
 * Rust binary (`src/bin/parity_security.rs`), one question per line.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { join } from "node:path";

export function startRust() {
  const child: ChildProcessWithoutNullStreams = spawn(join(import.meta.dir, "target/debug/parity_security"), [], { stdio: "pipe" });
  const lines = createInterface({ input: child.stdout });
  const waiting: Array<(line: string) => void> = [];
  lines.on("line", (line) => waiting.shift()?.(line));
  child.stderr.on("data", () => {});
  child.on("exit", () => { while (waiting.length) waiting.shift()!(JSON.stringify({ driverDied: true })); });
  return {
    ask(op: string, args: unknown = {}): Promise<any> {
      return new Promise((resolve) => {
        waiting.push((line) => resolve(JSON.parse(line)));
        child.stdin.write(JSON.stringify({ op, args }) + "\n");
      });
    },
    stop() { child.kill(); },
  };
}

export function plain<T>(value: T): T {
  return value === undefined ? (null as T) : JSON.parse(JSON.stringify(value));
}
