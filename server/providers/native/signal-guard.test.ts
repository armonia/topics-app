/**
 * The native `bash` cannot signal processes that are not the agent's, even
 * when the pids only appear at run time (`kill $(lsof ...)`, the 11/12
 * incident). Only fake `sleep` processes owned by this test are used.
 *
 * @covers CHAT-NTOOL-09
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeTool } from "./tools";

const workspace = realpathSync(mkdtempSync(join(tmpdir(), "sg-ws-")));
const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), "sg-other-")));
const spawned: ChildProcess[] = [];
// A duration no other process on the machine uses, so a pattern matches only ours.
const MARK = String(3_000_000 + Math.floor(Math.random() * 900_000));

function fakeProcess(cwd: string, mark = MARK): number {
  const c = spawn("sleep", [mark], { cwd, stdio: "ignore" });
  spawned.push(c);
  return c.pid!;
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const bash = (command: string) => executeTool("bash", { command }, { workspace });

afterAll(() => {
  for (const c of spawned) try { c.kill("SIGKILL"); } catch {}
  for (const pid of orphans) try { process.kill(pid, "SIGKILL"); } catch {}
  for (const dir of testDirs) rmSync(dir, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
  rmSync(elsewhere, { recursive: true, force: true });
});

describe("signal guard of the native bash", () => {
  test("incident: a run-time list of foreign pids is refused and nobody is signalled", async () => {
    const pids = Array.from({ length: 8 }, () => fakeProcess(elsewhere));
    const r = await bash(`P=$(printf '%s\\n' ${pids.join(" ")}); kill $P`);
    expect(r.isError).toBe(true);
    expect(r.content).toContain("topics signal guard: refused");
    expect(pids.every(alive)).toBe(true);
  });

  test("xargs kill and kill -9 of a foreign pid are refused too", async () => {
    const pid = fakeProcess(elsewhere);
    expect((await bash(`echo ${pid} | xargs kill`)).isError).toBe(true);
    expect((await bash(`kill -9 ${pid}`)).isError).toBe(true);
    expect(alive(pid)).toBe(true);
  });

  test("pkill matching foreign processes is refused", async () => {
    const pid = fakeProcess(elsewhere);
    const r = await bash(`pkill -f "sleep ${MARK}"`);
    expect(r.isError).toBe(true);
    expect(alive(pid)).toBe(true);
  });

  test("the agent's own child is killed", async () => {
    const r = await bash(`sleep 300 & c=$!; kill $c; wait $c; echo "status $?"`);
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("status 143");
  });

  test("a server running in the workspace (started by an earlier call) is killed", async () => {
    const pid = fakeProcess(workspace);
    const r = await bash(`kill ${pid}`);
    expect(r.isError).toBeFalsy();
    await Bun.sleep(200);
    expect(alive(pid)).toBe(false);
  });

  test("command kill, builtin kill and unset -f kill cannot skip the guard", async () => {
    const pid = fakeProcess(elsewhere);
    for (const cmd of [`command kill ${pid}`, `builtin kill ${pid}`, `unset -f kill; kill ${pid}`, `bash -c 'builtin kill ${pid}'`]) {
      expect((await bash(cmd)).isError).toBe(true);
    }
    await Bun.sleep(100);
    expect(alive(pid)).toBe(true);
  });

  test("pkill -f on five of the agent's processes in the workspace passes", async () => {
    // Its own mark: the foreign sleeps of the tests above must not match.
    const own = String(Number(MARK) + 1);
    const pids = Array.from({ length: 5 }, () => fakeProcess(workspace, own));
    const r = await bash(`pkill -f "sleep ${own}"`);
    expect(r.isError).toBeFalsy();
    await Bun.sleep(200);
    expect(pids.some(alive)).toBe(false);
  });

  test("a detached script stops its own child, and still no foreign process", async () => {
    const foreign = fakeProcess(elsewhere);
    const script = join(elsewhere, "detached.sh");
    const report = join(elsewhere, "report");
    // The sleep lets the tool's shell exit first; the cwd keeps the workspace rule out.
    writeFileSync(script, [
      `cd '${elsewhere}'`, "sleep 300 & own=$!", "sleep 1",
      "kill $own; a=$?", `kill ${foreign}; b=$?`,
      `echo "$a $b $own" > '${report}.tmp'; mv '${report}.tmp' '${report}'`,
    ].join("\n"));
    expect((await bash(`(nohup bash '${script}' >/dev/null 2>&1 &)`)).isError).toBeFalsy();
    for (let i = 0; i < 300 && !existsSync(report); i++) await Bun.sleep(20);
    const [own, other, pid] = readFileSync(report, "utf8").trim().split(" ").map(Number);
    orphans.push(pid!);
    expect({ own, other }).toEqual({ own: 0, other: 1 });
    expect(await gone(pid!)).toBe(true);
    expect(alive(foreign)).toBe(true);
  }, 15_000);

  test("a caller that runs the server vouches for nothing below it", async () => {
    // Where an orphan falls to `systemd --user`, the caller is the process above every chat.
    const script = join(elsewhere, "hosts-the-server.sh");
    const report = join(elsewhere, "hosts-report");
    writeFileSync(script, [
      `cd '${elsewhere}'`, "sleep 300 & other=$!", "sleep 300 & server=$!", "sleep 1",
      "export TOPICS_SIGNAL_GUARD_PROTECT=$server", "kill $other; a=$?",
      `echo "$a $other $server" > '${report}.tmp'; mv '${report}.tmp' '${report}'`,
    ].join("\n"));
    expect((await bash(`(nohup bash '${script}' >/dev/null 2>&1 &)`)).isError).toBeFalsy();
    for (let i = 0; i < 300 && !existsSync(report); i++) await Bun.sleep(20);
    const [refusal, other, server] = readFileSync(report, "utf8").trim().split(" ").map(Number);
    orphans.push(other!, server!);
    expect(refusal).toBe(1);
    expect(alive(other!)).toBe(true);
  }, 15_000);

  test("a guard that replaced the tool's shell does not reach what its parent runs", async () => {
    const pid = fakeProcess(elsewhere);
    expect((await bash(`exec pkill -f "sleep ${MARK}"`)).isError).toBe(true);
    expect(alive(pid)).toBe(true);
  });

  test("a job spec still works", async () => {
    const r = await bash(`sleep 300 & kill %1; wait; echo done`);
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("done");
  });
});

// Fake watchers left behind by a test run: a script under its own `/tmp/topics-tt-*`.
const orphans: number[] = [];
const testDirs: string[] = [];
// Under /tmp itself: `tmpdir()` here is already a `topics-tt-` folder, owned by this live run.
const testDir = (label = "topics-tt-sg-") => {
  const dir = mkdtempSync(join("/tmp", label));
  testDirs.push(dir);
  return dir;
};

/** A running script of `dir`: an orphan (parent 1) by default, or a child of this test. */
async function fakeWatcher(dir: string, opts: { child?: boolean; args?: string[] } = {}): Promise<number> {
  const path = join(dir, "fswatch");
  const ready = join(elsewhere, `ready-${orphans.length}`);
  writeFileSync(path, `#!/bin/bash\n: > '${ready}'\nwhile :; do sleep 0.2; done\n`);
  chmodSync(path, 0o755);
  const args = opts.args ?? [];
  let pid: number;
  if (opts.child) {
    const c = spawn(path, args, { cwd: elsewhere, stdio: "ignore" });
    spawned.push(c);
    pid = c.pid!;
  } else {
    const r = Bun.spawnSync(["sh", "-c", `"$0" "$@" </dev/null >/dev/null 2>&1 & echo $!`, path, ...args], { cwd: elsewhere });
    pid = Number(r.stdout.toString().trim());
  }
  orphans.push(pid);
  for (let i = 0; i < 100 && !existsSync(ready); i++) await Bun.sleep(20);
  expect(existsSync(ready)).toBe(true);
  return pid;
}

// A dead orphan can stay a zombie until init reaps it: that counts as gone.
const running = (pid: number) => {
  const state = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]).stdout.toString().trim();
  return state !== "" && !state.startsWith("Z");
};
const gone = async (pid: number) => {
  for (let i = 0; i < 50 && running(pid); i++) await Bun.sleep(20);
  return !running(pid);
};

async function refused(command: string, pid: number, reason: string): Promise<void> {
  const r = await bash(command);
  expect(r.isError).toBe(true);
  expect(r.content).toContain("topics signal guard: refused");
  expect(r.content).toContain(`${pid}: ${reason}`);
  expect(alive(pid)).toBe(true);
}

describe("signal guard: the orphan of a Topics test", () => {
  test("TERM reaches an orphan whose test folder is gone", async () => {
    const dir = testDir();
    const pids = [await fakeWatcher(dir), await fakeWatcher(dir)];
    rmSync(dir, { recursive: true, force: true });
    const r = await bash(`kill ${pids.join(" ")}`);
    expect(r.content).not.toContain("refused");
    for (const pid of pids) expect(await gone(pid)).toBe(true);
  });

  test("TERM reaches an orphan whose test folder is left over from a dead process", async () => {
    const dir = testDir();
    const pid = await fakeWatcher(dir);
    writeFileSync(join(dir, ".owner-pid"), String(Bun.spawnSync(["sh", "-c", "echo $$"]).stdout).trim());
    expect((await bash(`kill -s TERM ${pid}`)).content).not.toContain("refused");
    expect(await gone(pid)).toBe(true);
  });

  test("any other signal is refused", async () => {
    const dir = testDir();
    const pid = await fakeWatcher(dir);
    rmSync(dir, { recursive: true, force: true });
    for (const cmd of [`kill -9 ${pid}`, `kill -KILL ${pid}`, `kill -s HUP ${pid}`, `command kill --signal KILL ${pid}`, `echo ${pid} | xargs kill -9`, `pkill -9 -f ${dir}/fswatch`]) {
      await refused(cmd, pid, "an orphan of a test takes TERM only");
    }
  });

  test("a process whose parent is alive is refused", async () => {
    const dir = testDir();
    const pid = await fakeWatcher(dir, { child: true });
    rmSync(dir, { recursive: true, force: true });
    await refused(`kill ${pid}`, pid, "its parent is not 1");
  });

  test("an orphan that only names a test folder as an argument is refused", async () => {
    const dir = testDir("sg-not-a-test-");
    const pid = await fakeWatcher(dir, { args: ["/tmp/topics-tt-sg-gone/fswatch"] });
    await refused(`kill ${pid}`, pid, "its program or script is not under a topics-tt- temp folder");
  });

  test("an orphan whose folder a live test uses is refused", async () => {
    const dir = testDir();
    const pid = await fakeWatcher(dir);
    // Marked by a live process, then unmarked while `bun test` is running.
    writeFileSync(join(dir, ".owner-pid"), String(process.pid));
    await refused(`kill ${pid}`, pid, `a live test uses ${dir}`);
    rmSync(join(dir, ".owner-pid"));
    await refused(`kill ${pid}`, pid, `a live test uses ${dir}`);
  });
});
