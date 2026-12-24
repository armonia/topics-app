/**
 * `harness.ts` reads the driver with `readline`, which also breaks a line at
 * U+2028 and U+2029, both legal inside a JSON string. Group g2 feeds those on
 * purpose (they are `\s` in JavaScript), so this splits on "\n" alone, and fails
 * the waiting calls if the driver dies.
 */
import { spawn, spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import type { Answer } from "./harness";

const CRATE = resolve(import.meta.dir, "..");

export function startDriver() {
  const built = spawnSync("cargo", ["build", "--quiet", "--bin", "driver"], { cwd: CRATE, stdio: "inherit" });
  if (built.status !== 0) throw new Error("cargo build failed");
  const target = process.env.CARGO_TARGET_DIR ?? join(CRATE, "target");
  const child = spawn(join(target, "debug", "driver"), [], { stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<{ done: (a: Answer) => void; fail: (e: Error) => void }> = [];
  let pending = "";
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop()!;
    for (const line of lines) waiting.shift()?.done(JSON.parse(line));
  });
  let dead = false;
  child.on("exit", (code) => {
    dead = true;
    for (const w of waiting.splice(0)) w.fail(new Error(`driver exited (${code})`));
  });
  return {
    call(fn: string, ...args: unknown[]): Promise<Answer> {
      return new Promise((done, fail) => {
        if (dead) return fail(new Error("driver exited"));
        waiting.push({ done, fail });
        child.stdin!.write(JSON.stringify({ fn, args }) + "\n");
      });
    },
    stop: () => child.kill(),
  };
}
