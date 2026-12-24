/**
 * A command that leaves a process behind keeps its wrapper waiting, for days
 * sometimes. That wait must start few processes, and still be ended by a Stop
 * in time to write the exit code. Real shells, real processes.
 *
 * @covers CMDRUN-07
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandArgv, DRAIN_SLOW_SEC, hasCommandShell } from "./command-process";

const real = test.skipIf(!hasCommandShell());
const dir = mkdtempSync(join(tmpdir(), "topics-drain-"));
const groups: number[] = [];

afterAll(() => {
  for (const pgid of groups) { try { process.kill(-pgid, "SIGKILL"); } catch { /* gone */ } }
  rmSync(dir, { recursive: true, force: true });
});

const until = async (ok: () => boolean, ms: number) => {
  const end = Date.now() + ms;
  while (Date.now() < end && !ok()) await Bun.sleep(50);
  return ok();
};

/** The wrapper with its fast phase cut to four rounds, so the long wait starts soon. */
function launch(name: string, command: string, env: Record<string, string> = {}) {
  // One temp directory for all, as on a real machine: it is where the waiting wrappers share the `ps` snapshot.
  const tmp = join(dir, "tmp");
  mkdirSync(tmp, { recursive: true });
  const p = { exit: join(dir, `${name}.exit`), stop: join(dir, `${name}.stop`) };
  const argv = commandArgv(command, p.exit, p.stop)!;
  argv[2] = argv[2]!.replace(/_topics_fast_rounds=\d+/, "_topics_fast_rounds=4");
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true, env: { ...process.env, TMPDIR: tmp, ...env } });
  groups.push(proc.pid);
  return { proc, ...p };
}

/** Is the wrapper in its long pause: a `sleep` of that length in its group. */
const longSleeps = (pgid: number) =>
  Bun.spawnSync(["ps", "-A", "-o", "pgid=,args="]).stdout.toString().split("\n")
    .filter((l) => l.trim().startsWith(`${pgid} `) && l.endsWith(`sleep ${DRAIN_SLOW_SEC}`)).length;

/** A PATH whose helpers log one line per process started, then run the real ones. */
function countingPath(): { path: string; log: string } {
  const bin = join(dir, "bin");
  const log = join(dir, "started.log");
  mkdirSync(bin, { recursive: true });
  for (const name of ["sleep", "id", "date", "find", "ps", "cat", "touch", "mv", "rm", "rmdir", "mkdir"]) {
    const found = Bun.which(name);
    if (!found) throw new Error(`${name} is not installed`);
    writeFileSync(join(bin, name), `#!/bin/sh\necho ${name} >> "${log}"\nexec "${found}" "$@"\n`);
    chmodSync(join(bin, name), 0o755);
  }
  return { path: `${bin}:${process.env.PATH}`, log };
}

describe("a long wait on a process left behind", () => {
  real("starts few processes, and asks for the user id once", async () => {
    const waiting = 30;
    const { path, log } = countingPath();
    const read = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []);
    const sleep = Bun.which("sleep")!;
    const runs = Array.from({ length: waiting }, (_, i) => launch(`count-${i}`, `${sleep} 60 >/dev/null 2>&1 & exit 0`, { PATH: path }));
    // Past the fast rounds.
    await Bun.sleep(7_000);
    const before = read().length;
    await Bun.sleep(DRAIN_SLOW_SEC * 1000);
    const lines = read();
    const window = lines.slice(before);
    expect(runs.every((r) => r.proc.exitCode === null)).toBe(true);
    // One round per wrapper (`sleep`, `date`) and the shared refreshes; once a second it was over 1000.
    expect(window.length).toBeLessThan(waiting * 5);
    expect(window.filter((l) => l === "sleep").length).toBeLessThanOrEqual(waiting * 2);
    expect(lines.filter((l) => l === "id").length).toBeLessThanOrEqual(waiting);
    for (const r of runs) process.kill(-r.proc.pid, "SIGKILL");
  }, 40_000);

  /** A peer that takes `seconds` to leave after a TERM, and says when it can be signalled. */
  const slowPeer = (ready: string, seconds: number) =>
    `/bin/sh -c 'trap "sleep ${seconds}; exit 0" TERM; : > ${ready}; while :; do sleep 0.1; done' >/dev/null 2>&1 & exit 0`;

  for (const [name, stop] of [
    ["a Stop (stop file, then TERM to the group)", (pid: number, path: string) => { writeFileSync(path, ""); process.kill(-pid, "SIGTERM"); }],
    ["a TERM to the group with no stop file", (pid: number) => { process.kill(-pid, "SIGTERM"); }],
  ] as const) {
    real(`${name} is not slept through: the exit code is written as soon as the peer leaves`, async () => {
      const ready = join(dir, `${crypto.randomUUID()}.ready`);
      const r = launch(crypto.randomUUID(), slowPeer(ready, 1));
      expect(await until(() => existsSync(ready), 5_000)).toBe(true);
      expect(await until(() => longSleeps(r.proc.pid) === 1, 8_000)).toBe(true);
      const started = Date.now();
      stop(r.proc.pid, r.stop);
      await r.proc.exited;
      expect(Date.now() - started).toBeLessThan(6_000);
      expect(readFileSync(r.exit, "utf8").trim()).toBe("0");
    }, 30_000);
  }

  real("a TERM to the leader alone neither ends it nor leaves its long sleep behind", async () => {
    const ready = join(dir, "alone.ready");
    const r = launch("alone", slowPeer(ready, 0));
    expect(await until(() => existsSync(ready), 5_000)).toBe(true);
    expect(await until(() => longSleeps(r.proc.pid) === 1, 8_000)).toBe(true);
    for (let i = 0; i < 200; i++) { process.kill(r.proc.pid, "SIGTERM"); await Bun.sleep(5); }
    expect(r.proc.exitCode).toBeNull();
    expect(longSleeps(r.proc.pid)).toBeLessThanOrEqual(1);
  }, 30_000);

  real("a peer that ends on its own is still seen", async () => {
    const r = launch("own-end", "sleep 6 >/dev/null 2>&1 & exit 7");
    const started = Date.now();
    await r.proc.exited;
    expect(Date.now() - started).toBeLessThan(6_000 + DRAIN_SLOW_SEC * 1500 + 2_000);
    expect(readFileSync(r.exit, "utf8").trim()).toBe("7");
  }, 40_000);
});
