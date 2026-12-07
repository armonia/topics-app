/**
 * Waiting commands must not poll `ps`: every `ps` is a user lookup against the
 * directory daemon on macOS, and N waiting commands used to cost N per second.
 *
 * @covers CARDPROCESS-01
 */
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "topics-ps-polling-"));
const { commandArgv } = await import("./command-process");
const live: Array<ReturnType<typeof Bun.spawn>> = [];

afterAll(() => {
  for (const proc of live) { try { process.kill(-proc.pid, "SIGKILL"); } catch { /* best-effort: already gone */ } }
  rmSync(dir, { recursive: true, force: true });
});

// A `ps` that logs each call, then runs the real one.
function shimPs(): { bin: string; log: string } {
  const bin = join(dir, "bin");
  const log = join(dir, "ps.log");
  mkdirSync(bin, { recursive: true });
  const real = Bun.which("ps");
  if (!real) throw new Error("ps is not installed");
  writeFileSync(join(bin, "ps"), `#!/bin/sh\necho x >> "${log}"\nexec "${real}" "$@"\n`);
  chmodSync(join(bin, "ps"), 0o755);
  return { bin, log };
}

test("10 commands waiting on a lingering peer for 10 s launch at most 10 ps", async () => {
  const { bin, log } = shimPs();
  const tmp = join(dir, "tmp");
  mkdirSync(tmp);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp };
  const procs = Array.from({ length: 10 }, (_, i) => {
    const exitPath = join(dir, `${i}.exit`);
    const argv = commandArgv("sleep 12 >/dev/null 2>&1 & exit 0", exitPath, join(dir, `${i}.stop`));
    if (!argv) throw new Error("POSIX command shell is unavailable");
    const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true, env });
    live.push(proc);
    return proc;
  });
  await Bun.sleep(10_000);
  const calls = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0;
  expect(calls).toBeLessThanOrEqual(10);
  expect(procs.every((p) => p.exitCode === null)).toBe(true);
}, 20_000);

test("a command that ends with no peers is seen to end within 1 second", async () => {
  const { bin } = shimPs();
  const exitPath = join(dir, "quick.exit");
  const argv = commandArgv("exit 3", exitPath, join(dir, "quick.stop"));
  if (!argv) throw new Error("POSIX command shell is unavailable");
  // Baseline: the cost of spawning a bare shell on this (possibly loaded) machine, so the bound measures the wrapper and not the runner.
  const baseStart = Date.now();
  await Bun.spawn(["sh", "-c", "exit 3"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited;
  const baseline = Date.now() - baseStart;
  const started = Date.now();
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: join(dir, "tmp2") } });
  live.push(proc);
  await proc.exited;
  expect(Date.now() - started).toBeLessThan(1000 + baseline * 3);
  expect(readFileSync(exitPath, "utf8").trim()).toBe("3");
});
