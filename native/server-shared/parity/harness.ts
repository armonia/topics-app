/**
 * Runs the same input through Bun's function and through the Rust driver.
 * `call` answers `{ ok }` or `{ error }`, the shape `bunSide` gives for Bun.
 */
import { spawn, spawnSync } from "node:child_process";
import { join, resolve } from "node:path";

const CRATE = resolve(import.meta.dir, "..");
/** The environment of the run, before a test gives itself a HOME: rustup finds its toolchain there. */
const BUILD_ENV = { ...process.env };

export type Answer = { ok: unknown } | { error: string };

export function startDriver(env: Record<string, string> = {}, cwd?: string) {
  const built = spawnSync("cargo", ["build", "--quiet", "--bin", "driver"], { cwd: CRATE, env: BUILD_ENV, stdio: "inherit" });
  if (built.status !== 0) throw new Error("cargo build failed");
  const target = process.env.CARGO_TARGET_DIR ?? join(CRATE, "target");
  const child = spawn(join(target, "debug", "driver"), [], {
    env: { ...process.env, ...env },
    cwd,
    stdio: ["pipe", "pipe", "inherit"],
  });
  const waiting: Array<{ done: (line: string) => void; fail: (e: Error) => void }> = [];
  // Split on "\n" alone: readline also breaks on U+2028 and U+2029, which JSON carries raw.
  let rest = "";
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop()!;
    for (const line of lines) waiting.shift()?.done(line);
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
        waiting.push({ done: (line) => done(JSON.parse(line)), fail });
        child.stdin!.write(JSON.stringify({ fn, args }) + "\n");
      });
    },
    stop: () => child.kill(),
  };
}

/** Bun's answer in the driver's shape; what JSON drops is dropped here too. */
export function bunSide(run: () => unknown): Answer {
  try {
    const value = run();
    return { ok: value === undefined ? null : JSON.parse(JSON.stringify(value) ?? "null") };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}
