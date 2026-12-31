/**
 * REAL PROCESSES, REAL SIGNALS: a tree is stopped, whoever stopped it dies, and
 * the tree must go on. Only processes this test spawned are ever signalled: the
 * sweep is given a table cut down to them.
 *
 * @covers KANBAN-FROZEN-ORPHAN-01
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createThawGuard } from "../../runtime/lib/thaw-guard";
import { readEnvOrigin } from "../../scripts/lib/bridge/detached-lineage";
import { readProcessStates, readStartTimes } from "../lib/process-snapshot";
import { ofPersonalShell, parseProcRows, readOrphanTable, sweepOrphans } from "./orphan-thaw";

const dirs: string[] = [];
const spawned: number[] = [];

afterEach(() => {
  for (const pid of spawned.splice(0)) {
    for (const target of [-pid, pid]) {
      try { process.kill(target, "SIGKILL"); } catch { /* gone */ }
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "orphan-thaw-"));
  dirs.push(dir);
  return dir;
}

async function until<T>(what: string, read: () => T | Promise<T>, ok: (v: T) => boolean, timeoutMs = 20_000): Promise<T> {
  const from = Date.now();
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() - from > timeoutMs) throw new Error(`timed out waiting for ${what} (last: ${JSON.stringify(v)})`);
    await Bun.sleep(100);
  }
}

const stateOf = async (pid: number): Promise<string> => (await readProcessStates([pid]))?.get(pid) ?? "";
const ppidOf = (pid: number): number => Number(Bun.spawnSync(["ps", "-o", "ppid=", "-p", String(pid)]).stdout.toString().trim());

/** A shell and its sleeping child, in a group of their own, whose parent is already dead. */
async function orphan(env: Record<string, string>, argv0 = "sleeper"): Promise<number> {
  const out = join(scratch(), "pid");
  const starter = Bun.spawn(
    [process.execPath, "-e", `
      const c = require("node:child_process").spawn("/bin/sh", ["-c", "sleep 60; :", ${JSON.stringify(argv0)}], { detached: true, stdio: "ignore", env: ${JSON.stringify({ PATH: "/bin:/usr/bin", ...env })} });
      c.unref();
      require("node:fs").writeFileSync(${JSON.stringify(out)}, String(c.pid));
    `],
    { stdin: "ignore", stdout: "ignore", stderr: "inherit" },
  );
  await starter.exited;
  const pid = Number(readFileSync(out, "utf8").trim());
  spawned.push(pid);
  await until("the orphan to lose its parent", () => ppidOf(pid), (p) => p === 1);
  return pid;
}

/** The real sweep, over the processes of this test only. */
function sweep(mine: number[], opts: { held?: Set<number>; settleMs?: number } = {}) {
  return sweepOrphans({
    table: async () => (await readOrphanTable())?.filter((r) => mine.includes(r.pid) || mine.includes(r.ppid)) ?? null,
    originOf: readEnvOrigin,
    personal: () => false,
    held: () => opts.held ?? new Set(),
    signal: (pid, sig) => { process.kill(pid, sig); },
    sleep: (ms) => Bun.sleep(ms),
    log: () => {},
    selfPid: process.pid,
    settleMs: opts.settleMs ?? 200,
    graceMs: 200,
  });
}

describe.skipIf(process.platform === "win32")("a stopped tree whose owner is gone", () => {
  test("the freezer is killed and the tree it stopped goes on, with no server left", async () => {
    const dir = scratch();
    const harness = join(dir, "freezer.ts");
    // A server that freezes through its real ledger and is then killed outright.
    writeFileSync(harness, `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createSwapFreezeLedger, fileLedgerIo } from ${JSON.stringify(join(import.meta.dir, "swap-freeze-ledger"))};
import { readStartTimes } from ${JSON.stringify(join(import.meta.dir, "../lib/process-snapshot"))};
const child = spawn("/bin/sh", ["-c", "sleep 60; :"], { stdio: "ignore", detached: true });
const pid = child.pid!;
const lstart = (await readStartTimes([pid]))!.get(pid)!;
const ledger = createSwapFreezeLedger(fileLedgerIo(${JSON.stringify(join(dir, "ledger.json"))}, () => {}));
ledger.begin({ treeId: "t:1", sessionKey: "topic:t", frozenAt: Date.now(), root: { pid, lstart } });
ledger.addBatch("t:1", { groups: [{ pgid: pid, leaderLstart: lstart }], pids: [{ pid, lstart }] });
process.kill(-pid, "SIGSTOP");
writeFileSync(${JSON.stringify(join(dir, "frozen"))}, String(pid));
setInterval(() => {}, 1000);
`);
    const freezer = Bun.spawn([process.execPath, harness], { stdout: "ignore", stderr: "inherit" });
    spawned.push(freezer.pid);
    const marker = join(dir, "frozen");
    await until("the freeze", () => (existsSync(marker) ? readFileSync(marker, "utf8") : ""), (v) => v !== "");
    const pid = Number(readFileSync(marker, "utf8"));
    spawned.push(pid);
    await until("the child to stop", () => stateOf(pid), (s) => s.startsWith("T"));

    freezer.kill("SIGKILL");
    await freezer.exited;

    await until("the child to go on", () => stateOf(pid), (s) => s !== "" && !s.startsWith("T"));
  }, 60_000);

  test("the cap continues a tree whose owner is alive and stuck", async () => {
    const pid = await orphan({});
    const lstart = (await readStartTimes([pid]))!.get(pid)!;
    const guard = createThawGuard(join(scratch(), "guard"), { log: () => {}, maxSeconds: 1 });
    guard.watch("t", [{ pid, lstart }]);
    process.kill(-pid, "SIGSTOP");
    await until("the child to go on", () => stateOf(pid), (s) => !s.startsWith("T"));
  }, 30_000);

  test("the guard never signals a pid whose start time is not the recorded one", async () => {
    const pid = await orphan({});
    const dir = join(scratch(), "guard");
    createThawGuard(dir, { log: () => {}, maxSeconds: 0 }).watch("t", [{ pid, lstart: "Thu Jan  1 00:00:00 1970" }]);
    process.kill(-pid, "SIGSTOP");
    await Bun.sleep(2_000);
    expect(await stateOf(pid)).toStartWith("T");
  }, 30_000);

  test("a restarted server wakes what Topics started and left stopped", async () => {
    const pid = await orphan({ TOPICS_SESSION_KEY: "topic:t" });
    process.kill(-pid, "SIGSTOP");
    await until("the stop", () => stateOf(pid), (s) => s.startsWith("T"));
    expect(await sweep([pid])).toEqual({ woken: [pid], closed: [] });
    await until("it to go on", () => stateOf(pid), (s) => s !== "" && !s.startsWith("T"));
  }, 30_000);

  test("a check or a test browser left behind is closed, other work only woken", async () => {
    const check = await orphan({ TOPICS_CHECK_RUN: "1" });
    const browser = await orphan({ TOPICS_SESSION_KEY: "topic:t" }, "/x/ms-playwright/chrome");
    for (const pid of [check, browser]) process.kill(-pid, "SIGSTOP");
    await until("the stops", async () => [await stateOf(check), await stateOf(browser)], (s) => s.every((x) => x.startsWith("T")));
    const done = await sweep([check, browser]);
    expect(done.closed.sort()).toEqual([check, browser].sort());
    await until("them to end", async () => [await stateOf(check), await stateOf(browser)], (s) => s.every((x) => x === "" || x.startsWith("Z")));
  }, 30_000);

  test("a process Topics did not start is left exactly as it was", async () => {
    const pid = await orphan({}, "/x/ms-playwright/chrome");
    process.kill(-pid, "SIGSTOP");
    await until("the stop", () => stateOf(pid), (s) => s.startsWith("T"));
    expect(await sweep([pid])).toEqual({ woken: [], closed: [] });
    expect(await stateOf(pid)).toStartWith("T");
  }, 30_000);

  test("what a live freeze holds is not woken", async () => {
    const pid = await orphan({ TOPICS_SESSION_KEY: "topic:t" });
    process.kill(-pid, "SIGSTOP");
    await until("the stop", () => stateOf(pid), (s) => s.startsWith("T"));
    expect(await sweep([pid], { held: new Set([pid]) })).toEqual({ woken: [], closed: [] });
    expect(await stateOf(pid)).toStartWith("T");
  }, 30_000);
});

describe("what a person started from their own shell", () => {
  const rows = parseProcRows("  20     1    20 T    Mon Jan  5 10:00:00 2026 /bin/sh -c bun test");
  const run = async (personal: boolean) => {
    const sent: string[] = [];
    const out = await sweepOrphans({
      table: async () => rows,
      originOf: () => "agent",
      personal: () => personal,
      held: () => new Set(),
      signal: (pid, sig) => { sent.push(`${sig}:${pid}`); },
      sleep: async () => {},
      log: () => {},
      selfPid: 99,
    });
    return { out, sent };
  };

  test("a detached check is woken and never closed", async () => {
    const theirs = await run(true);
    expect(theirs.out).toEqual({ woken: [20], closed: [] });
    expect(theirs.sent.every((s) => s.startsWith("SIGCONT"))).toBe(true);
    expect((await run(false)).out.closed, "the same tree of an agent is closed").toEqual([20]);
  });

  test("it is named by the shell the fleet saw it under, or by its environment", () => {
    const i = { detached: new Map([["term:mine", [20]], ["topic:a", [30]]]), personal: new Set(["term:mine"]), sessionKeyOf: (pid: number) => (pid === 40 ? "term:mine" : null) };
    expect([20, 30, 40, 50].map((pid) => ofPersonalShell(pid, i))).toEqual([true, false, true, false]);
  });
});
