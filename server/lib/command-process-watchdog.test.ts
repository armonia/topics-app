/**
 * The watchdog subshell of a scheduled command's wrapper must take its `sleep`
 * with it when TERM lands right after the fork: a `sleep` left in the group
 * keeps the leader's drain waiting until the time limit, and the exit code of
 * a command that ended in milliseconds is never written. Needs a POSIX shell.
 *
 * @covers CMDRUN-07
 */
import { describe, expect, test } from "bun:test";
import { execSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  real("TERM between the fork of the sleep and the assignment of its pid leaves no sleep behind", async () => {
    const seconds = 3000 + Math.floor(Math.random() * 500);
    // The subshell signals itself right after the fork: the trap runs before `_topics_sleep=$!`, the window of the race. `exec` keeps the PPID on the watchdog subshell for shells (macOS sh) that do not exec the last command of a command substitution.
    const script = `( trap '${WATCHDOG_TERM_HANDLER}' TERM; sleep ${seconds} & kill -TERM "$(exec sh -c 'echo $PPID')"; _topics_sleep=$!; wait "$_topics_sleep" )`;
    try {
      spawnSync("/bin/sh", ["-c", script], { stdio: "ignore", timeout: 10_000 });
      // The TERM is delivered before the shell exits, but the sleep may still be dying when it returns: wait for it to go.
      const until = Date.now() + 3_000;
      while (pidsRunning(`sleep ${seconds}`).length > 0 && Date.now() < until) await Bun.sleep(25);
      expect(pidsRunning(`sleep ${seconds}`)).toEqual([]);
    } finally {
      for (const pid of pidsRunning(`sleep ${seconds}`)) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
    }
  });

  real("a host without ps still gets the TERM sent to the sleep", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wd-nops-"));
    const seconds = 3000 + Math.floor(Math.random() * 500);
    try {
      // A PATH holding only what the script needs: no `ps`, as in a slim container image.
      const bin = join(dir, "bin");
      mkdirSync(bin);
      for (const name of ["sleep", "sh"]) symlinkSync(execSync(`command -v ${name}`, { encoding: "utf8", shell: "/bin/sh" }).trim(), join(bin, name));
      const script = `( trap '${WATCHDOG_TERM_HANDLER}' TERM; sleep ${seconds} & _topics_sleep=$!; sleep 0.3; kill -TERM "$(exec sh -c 'echo $PPID')"; wait "$_topics_sleep" )`;
      spawnSync("/bin/sh", ["-c", script], { stdio: "ignore", timeout: 10_000, env: { ...process.env, PATH: bin } });
      const until = Date.now() + 3_000;
      while (pidsRunning(`sleep ${seconds}`).length > 0 && Date.now() < until) await Bun.sleep(25);
      expect(pidsRunning(`sleep ${seconds}`)).toEqual([]);
    } finally {
      for (const pid of pidsRunning(`sleep ${seconds}`)) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
      rmSync(dir, { recursive: true, force: true });
    }
  });
  real("a hung ps and a sleep that ignores TERM cannot hold the handler past its wall-clock cap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wd-hung-"));
    const seconds = 3000 + Math.floor(Math.random() * 500);
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      for (const name of ["sleep", "sh", "date", "rm", "cat"]) symlinkSync(execSync(`command -v ${name}`, { encoding: "utf8", shell: "/bin/sh" }).trim(), join(bin, name));
      // A `ps` that never answers.
      writeFileSync(join(bin, "ps"), "#!/bin/sh\nexec sleep 1000\n", { mode: 0o755 });
      // The sleep ignores TERM, so only the cap can end the handler.
      const script = `( trap '${WATCHDOG_TERM_HANDLER}' TERM; sh -c 'trap "" TERM; exec sleep ${seconds}' & _topics_sleep=$!; sleep 0.3; kill -TERM "$(exec sh -c 'echo $PPID')"; wait "$_topics_sleep" )`;
      const started = Date.now();
      const done = spawnSync("/bin/sh", ["-c", script], { stdio: "ignore", timeout: 20_000, env: { ...process.env, PATH: bin, TMPDIR: dir } });
      // The handler gave up on its own: it was not the 20 s timeout that ended it.
      expect(done.error).toBeUndefined();
      expect(Date.now() - started).toBeLessThan(8_000);
    } finally {
      for (const needle of [`sleep ${seconds}`, "sleep 1000"]) for (const pid of pidsRunning(needle)) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
      rmSync(dir, { recursive: true, force: true });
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
  real("never holds a sleep as long as the limit, so a TERM lost while it forks cannot leave one behind", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wd-cmd-"));
    const seconds = 3000 + Math.floor(Math.random() * 500);
    try {
      const argv = commandArgv("sleep 2", join(dir, "exit"), join(dir, "stop"), process.platform, { markPath: join(dir, "mark"), seconds })!;
      const child = spawn(argv[0]!, argv.slice(1), { detached: true, stdio: "ignore" });
      const ended = new Promise((done) => child.on("exit", done));
      // The command is still running, so the watchdog is alive: its sleep must be a short one.
      await Bun.sleep(700);
      expect(pidsRunning(`sleep ${seconds}`)).toEqual([]);
      await ended;
      expect(existsSync(join(dir, "exit"))).toBe(true);
    } finally {
      for (const pid of pidsRunning(`sleep ${seconds}`)) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

// A command that ends at once makes the leader TERM the watchdog right after forking
// it. Forked after the leader's `trap ':' TERM`, a dash watchdog (Linux's /bin/sh)
// dropped that TERM and lived for the whole limit, the leader's `wait` with it, and
// the exit code was never written (CI 148618421874). The wrappers' own text, cut
// right after the fork, with the leader's TERM sent at once.
describe("the watchdog forked by a wrapper", () => {
  const cut = (argv: string[]) => {
    const at = argv[2]!.indexOf("_topics_watchdog=$!");
    return [...argv.slice(0, 2), `${argv[2]!.slice(0, at)}_topics_watchdog=$!\nkill "$_topics_watchdog"; wait`, ...argv.slice(3)];
  };
  const endsAtOnce = (argv: string[]) => {
    const [, ...rest] = argv;
    const started = Date.now();
    spawnSync("/bin/sh", rest, { stdio: "ignore", timeout: 20_000 });
    return Date.now() - started;
  };
  real("a run_command's watchdog ends on a TERM sent right after its fork", () => {
    const dir = mkdtempSync(join(tmpdir(), "wd-fork-"));
    try {
      const argv = commandArgv("true", join(dir, "exit"), join(dir, "stop"), process.platform, { markPath: join(dir, "mark"), seconds: 600 })!;
      for (let i = 0; i < 10; i++) expect(endsAtOnce(cut(argv))).toBeLessThan(4_000);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60_000);
  real("a scheduled command's watchdog ends on a TERM sent right after its fork", () => {
    const dir = mkdtempSync(join(tmpdir(), "wd-fork-"));
    try {
      const argv = jobArgv(["true"], join(dir, "exit"), join(dir, "stop"), join(dir, "mark"), 600)!;
      for (let i = 0; i < 10; i++) expect(endsAtOnce(cut(argv))).toBeLessThan(4_000);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60_000);
});
