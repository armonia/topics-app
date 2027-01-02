/** The guard of a paused command, on real processes: who it continues and who it leaves stopped. */
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createThawGuard, startOf } from "../../runtime/lib/thaw-guard";

const dir = mkdtempSync(join(tmpdir(), "thaw-guard-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const ps = (column: string, pid: number, zone = "UTC"): string =>
  Bun.spawnSync(["ps", "-o", `${column}=`, "-p", String(pid)], { env: { PATH: process.env.PATH!, LC_ALL: "C", TZ: zone } }).stdout.toString().trim();

async function until(what: () => boolean, tries: number): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    if (what()) return true;
    await Bun.sleep(50);
  }
  return what();
}

/** @covers PROC-CLOCK-02 */
test.skipIf(process.platform === "win32")("a command paused in another time zone is continued, another process is not", async () => {
  const child = Bun.spawn(["sleep", "60"], { stdout: "ignore", stderr: "ignore", detached: true });
  const stopped = () => ps("stat", child.pid).startsWith("T");
  try {
    const now = startOf(child.pid);
    expect(now).not.toBe("");
    expect(now).not.toContain(" ");
    expect(startOf(child.pid)).toBe(now);
    for (const [name, lstart, wakes] of [
      ["another", `${now}0`, false],
      // Written by an earlier run, in Rome: a local date that does not say so.
      ["rome", ps("lstart", child.pid, "Europe/Rome"), true],
      ["now", now, true],
      // Nobody answered when it was stopped.
      ["unknown", "", true],
    ] as const) {
      process.kill(child.pid, "SIGSTOP");
      expect(await until(stopped, 100)).toBe(true);
      const lines: string[] = [];
      // No time left: the guard acts at once.
      createThawGuard(join(dir, name), { log: (line) => lines.push(line), maxSeconds: 0 }).watch(name, [{ pid: child.pid, lstart }]);
      const woke = await until(() => !stopped(), wakes ? 200 : 30);
      expect({ name, woke, lines }).toEqual({ name, woke: wakes, lines: [] });
    }
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
}, 30_000);

/** @covers PROC-CLOCK-02 */
test.skipIf(process.platform === "win32")("with a ps that fails, or never returns, whoever is alive is continued", async () => {
  const text = readFileSync(join(import.meta.dir, "../../runtime/lib/thaw-guard.sh"), "utf8");
  const child = Bun.spawn(["sleep", "60"], { stdout: "ignore", stderr: "ignore", detached: true });
  const stopped = () => ps("stat", child.pid).startsWith("T");
  try {
    const mark = ps("lstart", child.pid).split(/\s+/).join("_");
    for (const [name, body] of [["fails", "exit 1"], ["hangs", "exec sleep 20"]] as const) {
      const at = join(dir, name);
      mkdirSync(at);
      writeFileSync(join(at, "ps"), `#!/bin/sh\n${body}\n`);
      chmodSync(join(at, "ps"), 0o755);
      writeFileSync(join(at, "record"), `${child.pid} ${mark}\n`);
      const guard = text.replace("PATH=/bin:/usr/bin:$PATH", `PATH=${at}:/bin:/usr/bin`);
      expect(guard).not.toBe(text);
      process.kill(child.pid, "SIGSTOP");
      expect(await until(stopped, 100)).toBe(true);
      // An owner that is not there: the guard acts at once, and asks for two seconds.
      Bun.spawn(["/bin/sh", "-c", guard, "thaw-guard", join(at, "record"), "99999999", "0", "2"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true }).unref();
      expect({ name, woke: await until(() => !stopped(), 160) }).toEqual({ name, woke: true });
      expect(await until(() => !existsSync(join(at, "record")), 40)).toBe(true);
    }
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
}, 40_000);
