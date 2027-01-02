/**
 * Each threshold that gives up on a server program is made to fire: with a fake clock, and
 * with a fake server process that hangs, grows or breaks. No real server.
 *
 * @covers RUSTSRV-10, RUSTSRV-06
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { forgetSignals, limits, notPortedPath, notPortedRoutes, overload, readPs, sentinel, unaskedExit, type SentinelDeps, type Usage } from "./server-sentinel";
import { markHealthy, rejectedKeys } from "./server-way-back";

const L = limits({});
const MINUTE = 60_000;
const MB = 1024 * 1024;
const state = { pid: 7, port: 1, token: "t" };

/** A server whose figures are a function of the clock; it ends after `until`. */
function world(over: Partial<SentinelDeps> & { until?: number } = {}): SentinelDeps & { clock: () => number } {
  let clock = 0;
  const { until = 2 * 3_600_000, ...deps } = over;
  return {
    alive: () => clock < until,
    state: () => state,
    unhealthy: async () => null,
    usage: () => ({ rss: 100 * MB, cpuMs: 0 }),
    warn: () => {},
    notPorted: () => [],
    integrity: async () => [],
    sleep: async (ms) => void (clock += ms),
    now: () => clock,
    clock: () => clock,
    ...deps,
  };
}

/** Answers from the list in turn, the last one for ever. */
const probes = (answers: (string | null)[]) => async () => (answers.length > 1 ? answers.shift()! : answers[0]!);

describe("the numbers of the table", () => {
  test("are the defaults", () => {
    expect([L.everyMs, L.strikes, L.routes, L.routesMs, L.windowMs, L.memoryBytes, L.cpuShare, L.exits, L.exitsMs])
      .toEqual([10_000, 3, 3, 3_600_000, 30 * MINUTE, 1400 * MB, 1, 2, 3_600_000]);
  });
});

describe("healthz", () => {
  test("three probes in a row that are not 200 bring Bun back, without waiting for turns", async () => {
    const deps = world({ unhealthy: probes([null, "it answered 503", "no answer", "no answer"]) });
    expect(await sentinel(7, deps, L)).toEqual({ reason: "healthz failed 3 times in a row: no answer", drain: false });
    expect(deps.clock()).toBe(30_000);
  });

  test("two in a row do not", async () => {
    let n = 0;
    expect(await sentinel(7, world({ unhealthy: async () => (++n % 3 === 0 ? null : "slow"), until: 10 * MINUTE }), L)).toBeNull();
  });

  test("a server that never answered has the boot window first", async () => {
    const deps = world({ unhealthy: async () => "no answer" });
    expect((await sentinel(7, deps, L))?.reason).toStartWith("healthz failed 3 times");
    expect(deps.clock()).toBe(L.bootMs + 20_000);
  });

  test("a server already found healthy has no second boot window: silent from the first probe, Bun is back after three", async () => {
    const deps = world({ unhealthy: async () => "no answer" });
    expect(await sentinel(7, deps, L, true)).toEqual({ reason: "healthz failed 3 times in a row: no answer", drain: false });
    expect(deps.clock()).toBe(2 * L.everyMs);
  });

  test("a server never found healthy is left alone for the whole boot window", async () => {
    expect(await sentinel(7, world({ unhealthy: async () => "no answer", until: L.bootMs }), L, false)).toBeNull();
  });

  test("one miss right after the server was found healthy changes nothing", async () => {
    expect(await sentinel(7, world({ unhealthy: probes(["no answer", null]), until: 10 * MINUTE }), L, true)).toBeNull();
  });

  test("nothing to watch once the server ended", async () => {
    expect(await sentinel(7, world({ until: 0 }), L)).toBeNull();
  });
});

describe("routes not ported", () => {
  const home = mkdtempSync(join(tmpdir(), "sentinel-routes-"));
  const say = (lines: string[]) => writeFileSync(notPortedPath(home), lines.map((l) => `${l}\n`).join(""));

  test("three different ones in the first hour bring Bun back after the turns", async () => {
    say(["1000 GET /api/a", "2000 GET /api/b", "3000 POST /api/a"]);
    const found = await sentinel(7, world({ notPorted: () => notPortedRoutes(home, 0, L.routesMs) }), L);
    expect(found).toEqual({ reason: "3 routes not ported: GET /api/a, GET /api/b, POST /api/a", drain: true });
  });

  test("the same one many times, or past the first hour, or before the switch, does not count", () => {
    say(["500 GET /api/before", "1000 GET /api/a", "2000 GET /api/a", "3000 GET /api/b", `${1000 + L.routesMs + 1} GET /api/late`]);
    expect(notPortedRoutes(home, 1000, L.routesMs)).toEqual(["GET /api/a", "GET /api/b"]);
  });

  test("a new switch starts from nothing", () => {
    say(["1000 GET /api/a"]);
    forgetSignals(home);
    expect(notPortedRoutes(home, 0, L.routesMs)).toEqual([]);
  });
});

/** @covers RUSTSRV-10 */
describe("memory and CPU", () => {
  const DAY = 24 * 60 * MINUTE;
  /** The sentinel over `until`, with the real numbers: what it said and when. */
  const watched = async (at: (ms: number) => Usage, until = DAY) => {
    const said: [number, string][] = [];
    let deps: ReturnType<typeof world>;
    deps = world({ usage: () => at(deps.clock()), warn: (reason) => said.push([deps.clock() / MINUTE, reason]), until });
    return { gaveUp: await sentinel(7, deps, L), said };
  };

  test("CPU above a whole core for a day is said once, after 30 minutes, and the server stays", async () => {
    expect(await watched((ms) => ({ rss: 100 * MB, cpuMs: ms * 1.1 }))).toEqual({ gaveUp: null, said: [[30, "CPU at 110% of a core for 30 minutes"]] });
  });

  test("memory above 1400 MB for a day is said once, and not before 30 minutes", async () => {
    const heavy = () => ({ rss: 1401 * MB, cpuMs: 0 });
    expect(await watched(heavy)).toEqual({ gaveUp: null, said: [[30, "memory above 1400 MB for 30 minutes (now 1401 MB)"]] });
    expect((await watched(heavy, 29 * MINUTE)).said).toEqual([]);
  });

  test("a second stretch is said again, and a dip within the half hour starts it over", async () => {
    const { said } = await watched((ms) => ({ rss: (ms === 20 * MINUTE || ms === 2 * 60 * MINUTE ? 500 : 1500) * MB, cpuMs: 0 }), 4 * 60 * MINUTE);
    expect(said.map(([minute]) => Math.round(minute))).toEqual([50, 150]);
  });

  test("below the numbers, or a short burst, nothing is said", async () => {
    expect((await watched((ms) => ({ rss: 850 * MB, cpuMs: ms * 0.9 }))).said).toEqual([]);
    // Five minutes of three whole cores in a day of quiet.
    expect((await watched((ms) => ({ rss: 100 * MB, cpuMs: Math.min(ms, 5 * MINUTE) * 3 }))).said).toEqual([]);
    expect(overload([{ at: 0, rss: 2000 * MB, cpuMs: 0 }], L)).toBeNull();
  });

  test("the environment still sets both numbers", () => {
    const set = limits({ TOPICS_SENTINEL_MEMORY_MB: "500", TOPICS_SENTINEL_CPU_PCT: "20" });
    expect([set.memoryBytes, set.cpuShare]).toEqual([500 * MB, 0.2]);
  });

  test("ps is read on Linux and on macOS", () => {
    expect(readPs("  2048 00:01:05\n")).toEqual({ rss: 2 * MB, cpuMs: 65_000 });
    expect(readPs("1024   1:02.50")).toEqual({ rss: MB, cpuMs: 62_500 });
    expect(readPs("1024 1-00:00:01")).toEqual({ rss: MB, cpuMs: 86_401_000 });
    expect(readPs("")).toBeNull();
  });
});

test("an integrity_check that is not ok brings Bun back at once", async () => {
  const found = await sentinel(7, world({ integrity: async () => ["row 3 missing from index x"] }), L);
  expect(found).toEqual({ reason: "integrity_check: row 3 missing from index x", drain: false });
});

test("two unasked exits in an hour bring Bun back; asked ones and old ones do not count", () => {
  const home = mkdtempSync(join(tmpdir(), "sentinel-exits-"));
  expect(unaskedExit(home, 0, 0, L)).toBeNull();
  expect(unaskedExit(home, 137, 1000, L)).toBeNull();
  expect(unaskedExit(home, 0, 2000, L)).toBeNull();
  expect(unaskedExit(home, 1, 1000 + L.exitsMs, L)).toBeNull();
  expect(unaskedExit(home, 1, 2000 + L.exitsMs, L)).toBe("the process ended 2 times in an hour without being asked (code 1)");
  rmSync(home, { recursive: true, force: true });
});

/** @covers RUSTSRV-13 */
test("a restart that was asked for never brings Bun back", () => {
  const home = mkdtempSync(join(tmpdir(), "asked-restart-"));
  for (const at of [0, 1000, 2000]) expect(unaskedExit(home, 76, at, L)).toBeNull();
  // Only one real failure so far: the asked restarts left no mark beside it.
  expect(unaskedExit(home, 1, 3000, L)).toBeNull();
  rmSync(home, { recursive: true, force: true });
});

// ---- the real process: `server-engine.ts` against a fake server ----

const ENGINE = join(import.meta.dir, "server-engine.ts");
/** The program the fake server stands for, and the previous one kept beside it. */
const RUNNING = "a".repeat(40);
const PREVIOUS = "b".repeat(40);

/** Serves what the checks ask. Files in its folder change how it behaves. */
const FAKE = `
const { existsSync, writeFileSync, appendFileSync } = require("node:fs");
const [dir, home] = process.argv.slice(2);
process.on("SIGTERM", () => { if (!existsSync(dir + "/hang")) process.exit(0); });
const server = Bun.serve({ port: 0, idleTimeout: 0, async fetch(req) {
  const path = new URL(req.url).pathname;
  if (existsSync(dir + "/hang")) await new Promise(() => {});
  if (req.method === "POST") {
    appendFileSync(dir + "/asked", path + new URL(req.url).search + "\\n");
    setTimeout(() => process.exit(0), 50);
    return new Response("", { status: 202 });
  }
  return Response.json({ db: "ok", bundle: { ok: true } });
} });
writeFileSync(home + "/daemon-state.json", JSON.stringify({ pid: process.pid, port: server.port, token: "t" }));
`;

const children: ReturnType<typeof Bun.spawn>[] = [];
const folders: string[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

async function until(what: () => boolean, ms = 30_000): Promise<void> {
  for (const end = Date.now() + ms; !what(); ) {
    if (Date.now() > end) throw new Error("never happened");
    await Bun.sleep(50);
  }
}

/** A fake server, a previous program to go back to, and the check `start-prod.sh` runs beside it. */
function started(env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sentinel-live-"));
  folders.push(dir);
  const home = join(dir, "home");
  const data = join(dir, "data");
  mkdirSync(home);
  mkdirSync(data);
  const previous = join(home, "server-rs", PREVIOUS, "topics-server-rs");
  mkdirSync(dirname(previous), { recursive: true });
  writeFileSync(previous, `#!/bin/sh\necho '{"key":"${PREVIOUS}"}'\n`, { mode: 0o755 });
  markHealthy(home, PREVIOUS, dir);
  writeFileSync(join(home, "server-engine-running"), `${RUNNING}\n`);
  new Database(join(data, "topics.db")).run("CREATE TABLE t (id INTEGER)");
  const script = join(dir, "topics-server-rs.js");
  writeFileSync(script, FAKE);
  const childEnv = {
    ...process.env, TOPICS_HOME: home, DATA_DIR: data, TOPICS_DATA_DIR: data, TOPICS_ENGINE_STABLE_S: "0.2", TOPICS_ENGINE_EVERY_S: "0.1",
    TOPICS_SENTINEL_EVERY_S: "0.1", TOPICS_SENTINEL_STOP_S: "1", TOPICS_ALARM_BANNER: "0", ...env,
  };
  const spawn = (cmd: string[]) => {
    const child = Bun.spawn(cmd, { env: childEnv, stdout: "pipe", stderr: "inherit" });
    children.push(child);
    return child;
  };
  const server = spawn([process.execPath, script, dir, home]);
  const verdict = () => {
    try { return JSON.parse(readFileSync(join(home, "server-engine-verdict.json"), "utf8")) as { ok: boolean; reason: string }; } catch { return null; }
  };
  return { dir, home, data, server, spawn, verdict, given: () => rejectedKeys(home) };
}

async function watched(env: Record<string, string> = {}) {
  const w = started(env);
  await until(() => existsSync(join(w.home, "daemon-state.json")));
  const check = w.spawn([process.execPath, ENGINE, "check", "--pid", String(w.server.pid), "--key", RUNNING]);
  // Healthy first: what comes next is the sentinel's to see, not the boot check's.
  await until(() => w.verdict()?.ok === true);
  return { ...w, check };
}

describe.skipIf(process.platform === "win32")("a running server", () => {
  test("that hangs is killed and its program given up", async () => {
    // Three probes of the ten seconds of production ran past the test's limit on a loaded node.
    const w = await watched({ TOPICS_SENTINEL_CALL_S: "1" });
    writeFileSync(join(w.dir, "hang"), "");
    await w.check.exited;
    expect(w.given()).toEqual([RUNNING]);
    expect(w.verdict()?.reason).toStartWith("healthz failed 3 times in a row: no answer");
    await w.server.exited;
    expect(w.server.signalCode).toBe("SIGKILL");
    // Killed without this, nobody can tell why it had stopped (28/12). `sample` exists on macOS only.
    if (process.platform === "darwin") {
      const kept = join(w.home, "logs", "server-engine");
      const [sample, ...others] = readdirSync(kept);
      expect(others).toEqual([]);
      const text = readFileSync(join(kept, sample!), "utf8");
      expect(text).toContain("vm.swapusage");
      expect(text).toContain("Call graph:");
    }
  }, 90_000);

  test("whose database breaks is stopped", async () => {
    const w = await watched({ TOPICS_SENTINEL_INTEGRITY_S: "0.2" });
    writeFileSync(join(w.data, "topics.db"), "this is not a database ".repeat(200));
    await w.check.exited;
    await w.server.exited;
    expect(w.given()).toEqual([RUNNING]);
    expect(w.verdict()?.reason).toStartWith("integrity_check: SQLITE_NOTADB");
    expect(existsSync(join(w.dir, "asked"))).toBe(false);
  }, 60_000);

  test("that says three routes are not ported is asked to stop once idle", async () => {
    const w = await watched();
    writeFileSync(notPortedPath(w.home), ["a", "b", "c"].map((r) => `${Date.now()} GET /api/${r}\n`).join(""));
    await w.check.exited;
    await w.server.exited;
    expect(w.given()).toEqual([RUNNING]);
    expect(w.verdict()?.reason).toStartWith("3 routes not ported");
    expect(readFileSync(join(w.dir, "asked"), "utf8")).toBe("/__daemon/restart-when-idle?zeroTurns=1\n");
  }, 60_000);

  /** @covers RUSTSRV-06 */
  test("that takes too much memory is read from ps, said, and left running", async () => {
    const w = await watched({ TOPICS_SENTINEL_MEMORY_MB: "1", TOPICS_SENTINEL_WINDOW_S: "1" });
    const queued = () => { try { return readFileSync(join(w.home, "server-engine-unsaid"), "utf8"); } catch { return ""; } };
    // This stand-in takes no notification: the news stays queued.
    await until(() => queued().includes("memory above 1 MB"));
    expect(w.given()).toEqual([]);
    expect(w.verdict()?.ok).toBe(true);
    expect(w.server.exitCode).toBeNull();
  }, 60_000);

  test("a proven program that ends twice without being asked is given up", async () => {
    const w = started();
    markHealthy(w.home, RUNNING, w.dir);
    for (const [code, expected] of [["0", []], ["76", []], ["137", []], ["101", [RUNNING]]] as const) {
      await w.spawn([process.execPath, ENGINE, "exited", "--pid", code, "--key", RUNNING, "--code", code]).exited;
      expect(w.given()).toEqual([...expected]);
    }
    expect(w.verdict()?.reason).toContain("2 times in an hour");
  }, 60_000);

  test("one that never passed a boot check is given up at its first unasked end", async () => {
    const w = started();
    await w.spawn([process.execPath, ENGINE, "exited", "--pid", "1", "--key", RUNNING, "--code", "101"]).exited;
    expect(w.given()).toEqual([RUNNING]);
  }, 60_000);
});

describe.skipIf(process.platform === "win32")("the way back by hand", () => {
  for (const [flag, asked] of [[null, "/__daemon/restart-when-idle?zeroTurns=1"], ["--now", "/__daemon/shutdown"]] as const) {
    test(`previous ${flag ?? "(no flag)"} asks ${asked}`, async () => {
      const w = started();
      writeFileSync(join(w.home, "server-engine-supervisor"), String(process.pid));
      await until(() => existsSync(join(w.home, "daemon-state.json")));
      const back = w.spawn([process.execPath, ENGINE, "previous", ...(flag ? [flag] : [])]);
      await w.server.exited;
      // What the supervisor does next: the previous program, found healthy by its check.
      const next = w.spawn([process.execPath, join(w.dir, "topics-server-rs.js"), w.dir, w.home]);
      writeFileSync(join(w.home, "server-engine-verdict.json"), JSON.stringify({ pid: next.pid, ok: true, reason: "healthy" }));
      expect(await back.exited).toBe(0);
      expect(readFileSync(join(w.dir, "asked"), "utf8")).toBe(`${asked}\n`);
      expect(w.given()).toEqual([RUNNING]);
    }, 60_000);
  }
});

test("the supervisor tells how each server ended, before it chooses a program again", () => {
  const supervisor = readFileSync(join(import.meta.dir, "start-prod.sh"), "utf8");
  const told = supervisor.indexOf('server-engine.ts" exited --pid');
  expect(told).toBeGreaterThan(supervisor.indexOf('wait "$SERVER_PID"; code=$?'));
});
