/**
 * The watchdog subshell of a scheduled command's wrapper must take its `sleep`
 * with it when TERM lands right after the fork: a `sleep` left in the group
 * keeps the leader's drain waiting until the time limit, and the exit code of
 * a command that ended in milliseconds is never written. Needs a POSIX shell.
 *
 * @covers SCHED-04
 */
import { describe, expect, test } from "bun:test";
import { execSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandArgv, hasCommandShell, jobArgv, WATCHDOG_TERM_HANDLER, WATCHDOG_TICK_SEC } from "./command-process";

const real = test.skipIf(!hasCommandShell());

/** Pids of the processes whose command line holds `needle`, the probe itself excluded. */
const pidsRunning = (needle: string) =>
  execSync("ps -eo pid=,args=", { encoding: "utf8" }).split("\n")
    .filter((line) => line.includes(needle) && !line.includes("ps -eo"))
    .map((line) => Number(line.trim().split(/\s+/)[0]));

describe("watchdog TERM handler", () => {
  real("TERM between the fork of the sleep and the assignment of its pid leaves no sleep behind", () => {
    const seconds = 3000 + Math.floor(Math.random() * 500);
    // The subshell signals itself right after the fork: the trap runs before `_topics_sleep=$!`, the window of the race. `exec` keeps the PPID on the watchdog subshell for shells (macOS sh) that do not exec the last command of a command substitution.
    const script = `( trap '${WATCHDOG_TERM_HANDLER}' TERM; sleep ${seconds} & kill -TERM "$(exec sh -c 'echo $PPID')"; _topics_sleep=$!; wait "$_topics_sleep" )`;
    try {
      spawnSync("/bin/sh", ["-c", script], { stdio: "ignore", timeout: 10_000 });
      expect(pidsRunning(`sleep ${seconds}`)).toEqual([]);
    } finally {
      for (const pid of pidsRunning(`sleep ${seconds}`)) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
    }
  });
});

describe("watchdog deadline on the wall clock", () => {
  real("a clock that jumps past the deadline (the machine slept) stops the command within one tick", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wd-clock-"));
    try {
      // Fake `date +%s`: the first read is real, every later one is 1000 s ahead, as after a sleep.
      const bin = join(dir, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "date"), `#!/bin/sh\nif [ -e "${dir}/seen" ]; then echo $(( $(/bin/date +%s) + 1000 )); else : > "${dir}/seen"; /bin/date +%s; fi\n`, { mode: 0o755 });
      const argv = jobArgv(["sleep", "300"], join(dir, "exit"), join(dir, "stop"), join(dir, "mark"), 120)!;
      const started = Date.now();
      // Detached: the wrapper signals its own group, so it has to lead one, as the real spawn makes it.
      const child = spawn(argv[0]!, argv.slice(1), { detached: true, stdio: "ignore", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
      const killer = setTimeout(() => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* gone */ } }, 25_000);
      await new Promise((done) => child.on("exit", done));
      clearTimeout(killer);
      expect(Date.now() - started).toBeLessThan((WATCHDOG_TICK_SEC + 5) * 1000);
      expect(existsSync(join(dir, "mark"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("watchdog of a capped command", () => {
  real("wrappers of commands that end at once all write their exit code, none held by an orphaned sleep", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wd-cmd-"));
    // Many at once, so the machine is loaded enough for the TERM to land while the watchdog forks.
    const runs = Array.from({ length: 16 }, (_, i) => {
      const argv = commandArgv("exit 0", join(dir, `${i}.exit`), join(dir, `${i}.stop`), process.platform, { markPath: join(dir, `${i}.mark`), seconds: 3000 })!;
      const child = spawn(argv[0]!, argv.slice(1), { detached: true, stdio: "ignore" });
      const killer = setTimeout(() => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* gone */ } }, 50_000);
      return new Promise<void>((done) => child.on("exit", () => { clearTimeout(killer); done(); }));
    });
    try {
      await Promise.all(runs);
      const written = Array.from({ length: 16 }, (_, i) => existsSync(join(dir, `${i}.exit`))).filter(Boolean).length;
      expect(written).toBe(16);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 70_000);
});
