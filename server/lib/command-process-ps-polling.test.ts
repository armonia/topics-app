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
  // One refresh per second. The first `ps` is the startup scan; the bar counts what follows over a 10 s window: at most one per second, not one per command per second (100).
  const countCalls = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0);
  while (countCalls() === 0) await Bun.sleep(20);
  const started = Date.now();
  await Bun.sleep(10_000);
  const elapsedSec = (Date.now() - started) / 1000;
  const calls = countCalls() - 1;
  expect(calls).toBeLessThanOrEqual(Math.max(10, Math.ceil(elapsedSec)));
  expect(calls).toBeLessThan(procs.length * 5);
  expect(procs.every((p) => p.exitCode === null)).toBe(true);
}, 20_000);

test("a command that ends with no peers is seen to end within 1 second", async () => {
  const { bin } = shimPs();
  // An existing private TMPDIR: a missing one makes the wrapper fall back to the real /tmp and leave its snapshot there.
  const tmp2 = join(dir, "tmp2");
  mkdirSync(tmp2);
  const exitPath = join(dir, "quick.exit");
  const argv = commandArgv("exit 3", exitPath, join(dir, "quick.stop"));
  if (!argv) throw new Error("POSIX command shell is unavailable");
  // Baseline: the cost of spawning a bare shell on this (possibly loaded) machine, so the bound measures the wrapper and not the runner.
  const baseStart = Date.now();
  await Bun.spawn(["sh", "-c", "exit 3"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited;
  const baseline = Date.now() - baseStart;
  const started = Date.now();
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp2 } });
  live.push(proc);
  await proc.exited;
  expect(Date.now() - started).toBeLessThan(1000 + baseline * 3);
  expect(readFileSync(exitPath, "utf8").trim()).toBe("3");
});

// A refresher killed mid-scan leaves the shared lock behind; the next drains must not stall on it.
test("a lock left by a dead refresher does not stall the next command", async () => {
  const tmp = join(dir, "tmp3");
  mkdirSync(tmp);
  const userId = process.getuid?.() ?? 0;
  const lock = join(tmp, `topics-ps-snapshot-${userId}.lock`);
  mkdirSync(lock);
  const gone = Bun.spawn(["true"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  await gone.exited;
  writeFileSync(join(lock, "pid"), `${gone.pid}\n`);
  const exitPath = join(dir, "after-dead-lock.exit");
  const argv = commandArgv("exit 4", exitPath, join(dir, "after-dead-lock.stop"));
  if (!argv) throw new Error("POSIX command shell is unavailable");
  const started = Date.now();
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true, env: { ...process.env, TMPDIR: tmp } });
  live.push(proc);
  await proc.exited;
  expect(Date.now() - started).toBeLessThan(3000);
  expect(readFileSync(exitPath, "utf8").trim()).toBe("4");
});

test("a lock with no owner written is taken over after a few ticks", async () => {
  const tmp = join(dir, "tmp4");
  mkdirSync(tmp);
  const userId = process.getuid?.() ?? 0;
  mkdirSync(join(tmp, `topics-ps-snapshot-${userId}.lock`));
  const exitPath = join(dir, "after-blank-lock.exit");
  const argv = commandArgv("exit 5", exitPath, join(dir, "after-blank-lock.stop"));
  if (!argv) throw new Error("POSIX command shell is unavailable");
  const started = Date.now();
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true, env: { ...process.env, TMPDIR: tmp } });
  live.push(proc);
  await proc.exited;
  expect(Date.now() - started).toBeLessThan(8000);
  expect(readFileSync(exitPath, "utf8").trim()).toBe("5");
}, 15_000);

// The drain's scan runs inside the command's own shell: whatever a missing snapshot or a failing `ps` says must not reach the command's output.
test("a failing ps and a missing snapshot leave the command output untouched", async () => {
  const bin = join(dir, "failbin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "ps"), "#!/bin/sh\necho 'ps: scan exploded' >&2\nexit 2\n");
  chmodSync(join(bin, "ps"), 0o755);
  const tmp = join(dir, "tmp5");
  mkdirSync(tmp);
  const argv = commandArgv("echo hi; sleep 5 >/dev/null 2>&1 & exit 0", join(dir, "quiet.exit"), join(dir, "quiet.stop"));
  if (!argv) throw new Error("POSIX command shell is unavailable");
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp } });
  live.push(proc);
  await Bun.sleep(2500);
  try { process.kill(-proc.pid, "SIGKILL"); } catch { /* best-effort: already gone */ }
  const out = `${await new Response(proc.stdout).text()}${await new Response(proc.stderr).text()}`;
  expect(out.trim()).toBe("hi");
}, 15_000);

// The marker is created before the scan: when the temp directory refuses it, the shell's own "cannot create" message must not reach the output either.
test("a temp directory that refuses writes leaves the command output untouched", async () => {
  const tmp = join(dir, "tmp6");
  mkdirSync(tmp);
  chmodSync(tmp, 0o500);
  const argv = commandArgv("echo hi; sleep 3 >/dev/null 2>&1 & exit 0", join(dir, "ro.exit"), join(dir, "ro.stop"));
  if (!argv) throw new Error("POSIX command shell is unavailable");
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true, env: { ...process.env, TMPDIR: tmp } });
  live.push(proc);
  await Bun.sleep(2000);
  try { process.kill(-proc.pid, "SIGKILL"); } catch { /* best-effort: already gone */ }
  chmodSync(tmp, 0o700);
  const out = `${await new Response(proc.stdout).text()}${await new Response(proc.stderr).text()}`;
  expect(out.trim()).toBe("hi");
}, 15_000);
