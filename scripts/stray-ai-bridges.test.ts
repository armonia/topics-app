/**
 * The end-of-run check for ai-bridge daemons, proven on the real runner.
 *
 * @covers GATE-01
 */
import { slackMs } from "../tests/helpers/time-slack";
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GATE_HELD_ENV } from "./gate-slot.ts";
import { TEST_RUN_ENV, aiBridgesOfRun, newTestRunId, stopOwnAiBridges } from "./stray-ai-bridges.ts";

const ROOT = join(import.meta.dir, "..");
const FIXTURE = "./scripts/stray-ai-bridges.leaves-daemon.fixture.ts";

function runSuite(extraEnv: Record<string, string>, { topLevel = false } = {}) {
  // The inner runner's "entries appeared in the real temp folder" check is on
  // under GITHUB_ACTIONS and snapshots /tmp/topics-test, the base every other
  // file of the OUTER run shares. A neighbour running at the same time shows up
  // there as a leak of the fixture and turns the inner run red (unit job of
  // PR 4624). That check is not what this file proves, so it is switched off
  // unless the caller turns it back on through extraEnv.
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.GITHUB_ACTIONS;
  Object.assign(env, { [GATE_HELD_ENV]: "stray-ai-bridges.test", TOPICS_UNIT_SHARDS: "1", ...extraEnv });
  // `topLevel`: this suite is a run of its own, not one nested in the run that
  // started this file (which would hand it that run's marker and its judgement).
  if (topLevel) delete env[TEST_RUN_ENV];
  const run = spawnSync(process.execPath, ["scripts/test-unit-shards.ts", FIXTURE], {
    cwd: ROOT,
    encoding: "utf8",
    // Already inside this run's slot: the inner `bun test` must not queue for another.
    // One shard: the fixture races no neighbour while it is proven.
    env,
  });
  return { code: run.status, stderr: run.stderr };
}

describe("the check at the end of a unit run", () => {
  test("a run whose test leaves a daemon alive is red and names it, even with every test green", () => {
    const { code, stderr } = runSuite({});
    expect(stderr).toContain("1 ai-bridge daemon(s) started by this run are still alive");
    expect(stderr).toMatch(/pid \d+ {2}socket \S*stray-fixture-\S*ai-bridge\.sock/);
    expect(code).toBe(1);
  }, slackMs(60_000));

  test("the same run is green when the test stops its daemon", () => {
    const { code, stderr } = runSuite({ STRAY_FIXTURE_STOP: "1" });
    expect(stderr).not.toContain("still alive");
    expect(code, stderr).toBe(0);
  }, slackMs(60_000));
});

describe("the end-of-run sweep on a stalled machine", () => {
  test("a ps that does not answer is given up, well inside the hook timeout", () => {
    const dir = mkdtempSync(join(tmpdir(), "slow-ps-"));
    try {
      writeFileSync(join(dir, "ps"), "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
      const started = Date.now();
      const run = spawnSync(
        process.execPath,
        ["-e", 'const { stopOwnAiBridges } = await import("./scripts/stray-ai-bridges.ts"); await stopOwnAiBridges(500);'],
        { cwd: ROOT, encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.stderr).toContain("ps gave no list");
      expect(Date.now() - started).toBeLessThan(slackMs(20_000));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, slackMs(90_000));
});

describe("a neighbour run on the same host", () => {
  const foreignRows = () =>
    execFileSync("ps", ["-A", "-ww", "-o", "pid=,args="], { encoding: "utf8" })
      .split("\n")
      .filter((l) => /--socket \S*\/foreign-run-\S+\/ai-bridge\.sock/.test(l))
      .map((l) => ({ pid: Number(l.trim().split(/\s+/)[0]), dir: /(\S*\/foreign-run-[^/\s]+)\/ai-bridge\.sock/.exec(l)![1]! }));

  afterAll(() => {
    for (const { pid, dir } of foreignRows()) {
      try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a daemon of another run, alive beside this one, neither turns it red nor is ended by it", () => {
    // CI judgement on, as on a runner: the shared base is diffed at the end.
    const { code, stderr } = runSuite({ STRAY_FIXTURE_STOP: "1", STRAY_FIXTURE_FOREIGN: "1", CI: "1", GITHUB_ACTIONS: "true" }, { topLevel: true });
    const survivors = foreignRows();
    expect(stderr).not.toContain("still alive");
    expect(stderr).not.toContain("voci apparse");
    expect(code).toBe(0);
    // Not this run's: left alone, not ended with its strays.
    expect(survivors.length).toBe(1);
  }, slackMs(90_000));
});

describe("which daemons belong to a run", () => {
  const dir = mkdtempSync(join(tmpdir(), "stray-owner-"));
  const socket = join(dir, "ai-bridge.sock");
  const runId = newTestRunId();
  let pid = 0;
  // The directory is this file's own scratch: leaving it behind makes this
  // file red under the per-file TMPDIR check, so it goes here, not nowhere.
  afterAll(() => {
    if (pid) { try { process.kill(pid, "SIGTERM"); } catch { /* gone */ } }
    rmSync(dir, { recursive: true, force: true });
  });

  test("only the daemons carrying the run's own marker, never another run's or production's", async () => {
    const daemon = spawn(
      process.execPath,
      [join(ROOT, "server", "ai-bridge.mjs"), "--socket", socket, "--store-dir", join(dir, "store")],
      { detached: true, stdio: "ignore", env: { ...process.env, [TEST_RUN_ENV]: runId } },
    );
    daemon.unref();
    pid = daemon.pid ?? 0;
    for (let i = 0; i < 200 && !existsSync(socket); i++) await Bun.sleep(50);

    expect(aiBridgesOfRun(runId)).toEqual([{ pid, socket }]);
    // A prefix of the id is another run, not this one.
    expect(aiBridgesOfRun(runId.slice(0, -1))).toEqual([]);
    expect(aiBridgesOfRun(newTestRunId())).toEqual([]);
    // No id at all matches nothing, rather than every daemon on the machine.
    expect(aiBridgesOfRun("")).toEqual([]);
  }, 30_000);
});

describe("a test stops only the daemons it started", () => {
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const daemonScript = join(ROOT, "server", "ai-bridge.mjs");

  test("a daemon whose stale --parent-pid now names this process is left alone", async () => {
    // Production's daemon carries the pid of the server that spawned it, dead
    // since a restart (53082 carries 62481 on 25/09), and macOS hands pids out
    // again: the day a `bun test` gets that pid, its afterAll must not end
    // production. The decoy is started by a shell that exits, so, like
    // production, its parent is launchd and only its argv names us.
    const dir = mkdtempSync(join(tmpdir(), "stray-decoy-"));
    const env: Record<string, string | undefined> = { ...process.env };
    delete env[TEST_RUN_ENV];
    spawnSync("/bin/sh", ["-c", `nohup '${process.execPath}' '${daemonScript}' --socket '${dir}/d.sock' --store-dir '${dir}/store' --parent-pid ${process.pid} >/dev/null 2>&1 &`], { env });
    for (let i = 0; i < 100 && !existsSync(join(dir, "d.sock")); i++) await Bun.sleep(100);
    const row = execFileSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,args="], { encoding: "utf8" })
      .split("\n").find((l) => l.includes(`--socket ${dir}/d.sock`));
    const [pid, ppid] = (row ?? "").trim().split(/\s+/).map(Number);
    try {
      expect(ppid, "the decoy must not be our child, or it proves nothing").not.toBe(process.pid);
      await stopOwnAiBridges();
      expect(alive(pid!)).toBe(true);
    } finally {
      try { process.kill(pid!, "SIGKILL"); } catch { /* gone */ }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("a daemon this process did start is still stopped", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stray-own-"));
    const daemon = Bun.spawn([process.execPath, daemonScript, "--socket", join(dir, "o.sock"), "--store-dir", join(dir, "store"), "--parent-pid", String(process.pid)],
      { stdout: "ignore", stderr: "ignore" });
    try {
      for (let i = 0; i < 100 && !existsSync(join(dir, "o.sock")); i++) await Bun.sleep(100);
      await stopOwnAiBridges();
      expect(alive(daemon.pid)).toBe(false);
    } finally {
      try { daemon.kill("SIGKILL"); } catch { /* gone */ }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
