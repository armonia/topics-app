/**
 * The time cap of a background `run_command` lives in the wrapper: a watchdog
 * that stops a command at the deadline unless its group listens on a TCP port
 * (a service), and does nothing with no cap. Real shell, real processes.
 *
 * @covers RUNTIME-26
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandArgv, hasCommandShell } from "./command-process";
import { CAP_STOP_TEXT, processExitText } from "./process-exit-wake";

const real = test.skipIf(!hasCommandShell());
const dirs: string[] = [];
const groups: number[] = [];

afterEach(() => {
  for (const pgid of groups.splice(0)) { try { process.kill(-pgid, "SIGKILL"); } catch { /* gone */ } }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function launch(command: string, seconds: number) {
  const dir = mkdtempSync(join(tmpdir(), "cmd-cap-"));
  dirs.push(dir);
  const p = { exit: join(dir, "exit"), stop: join(dir, "stop"), mark: join(dir, "timeout") };
  const argv = commandArgv(command, p.exit, p.stop, process.platform, { markPath: p.mark, seconds })!;
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
  groups.push(proc.pid);
  return { proc, ...p };
}

const waitFor = async (ok: () => boolean, ms: number) => {
  const end = Date.now() + ms;
  while (Date.now() < end && !ok()) await Bun.sleep(100);
  return ok();
};

describe("command time cap", () => {
  real("a sleep past the cap ends within seconds, with the mark and the exit code written", async () => {
    const started = Date.now();
    const r = launch("sleep 30", 2);
    await r.proc.exited;
    expect(Date.now() - started).toBeLessThan(6000);
    expect(existsSync(r.mark)).toBe(true);
    expect(readFileSync(r.exit, "utf8").trim()).toMatch(/^\d+$/);
    expect(readFileSync(r.exit, "utf8").trim()).not.toBe("0");
  });

  real("a command holding a listening port outlives the cap", async () => {
    const r = launch("python3 -m http.server 0 --bind 127.0.0.1", 2);
    await Bun.sleep(4500);
    expect(r.proc.exitCode).toBeNull();
    expect(existsSync(r.mark)).toBe(false);
  });

  real("with the cap at 0 nothing limits it", async () => {
    const r = launch("sleep 4", 0);
    await r.proc.exited;
    expect(existsSync(r.mark)).toBe(false);
    expect(readFileSync(r.exit, "utf8").trim()).toBe("0");
  });

  real("a command that ends before the cap leaves no mark and no straggler", async () => {
    const r = launch("true", 2);
    await r.proc.exited;
    expect(await waitFor(() => existsSync(r.exit), 1000)).toBe(true);
    expect(existsSync(r.mark)).toBe(false);
  });
});

describe("the wake after a cap stop", () => {
  test("says the cap stopped it and what to do", () => {
    const text = processExitText({ processId: "p1", topicId: "t", label: "npm test", exitCode: 143, durationMs: 600_000, lines: [], timedOutAfterMinutes: 10 });
    expect(text).toContain(CAP_STOP_TEXT(10));
    expect(text).toContain("stopped by the time cap after 10 minutes");
    expect(text).toContain("schedule");
  });
});
