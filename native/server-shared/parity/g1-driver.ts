/**
 * `startDriver` of `harness.ts`, splitting the answers on `\n` only: `readline`
 * also breaks at U+2028 and U+2029, which JSON leaves raw inside a string.
 */
import { spawn, spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import type { Answer } from "./harness";

const CRATE = resolve(import.meta.dir, "..");

export function startLineDriver() {
  const built = spawnSync("cargo", ["build", "--quiet", "--bin", "driver"], { cwd: CRATE, stdio: "inherit" });
  if (built.status !== 0) throw new Error("cargo build failed");
  const target = process.env.CARGO_TARGET_DIR ?? join(CRATE, "target");
  const child = spawn(join(target, "debug", "driver"), [], { stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<{ done: (a: Answer) => void; fail: (e: Error) => void }> = [];
  let rest = "";
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop()!;
    for (const line of lines) waiting.shift()?.done(JSON.parse(line));
  });
  child.on("exit", () => waiting.splice(0).forEach((w) => w.fail(new Error("the driver stopped"))));
  return {
    call(fn: string, ...args: unknown[]): Promise<Answer> {
      return new Promise((done, fail) => {
        waiting.push({ done, fail });
        child.stdin!.write(JSON.stringify({ fn, args }) + "\n");
      });
    },
    stop: () => child.kill(),
  };
}
