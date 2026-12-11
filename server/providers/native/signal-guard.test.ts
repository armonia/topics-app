/**
 * The native `bash` cannot signal processes that are not the agent's, even
 * when the pids only appear at run time (`kill $(lsof ...)`, the 11/12
 * incident). Only fake `sleep` processes owned by this test are used.
 *
 * @covers CHAT-NTOOL-09
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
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

  test("a job spec still works", async () => {
    const r = await bash(`sleep 300 & kill %1; wait; echo done`);
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("done");
  });
});
