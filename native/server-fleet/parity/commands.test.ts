/**
 * The Rust command registry against the answers recorded from the Bun server
 * (`commands.cases.json`): each scenario starts the driver on its own state
 * folder and compares what it answers, and what it leaves on disk, with what
 * Bun did on the same requests.
 *
 *   cargo build --release --manifest-path native/server-fleet/Cargo.toml --bin commands_driver
 *   bun test ./native/server-fleet/parity/commands.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordedCases } from "../../recorded";

const root = realpathSync(mkdtempSync(join(tmpdir(), "commands-parity-")));
const BINARY = process.env.COMMANDS_DRIVER ?? join(import.meta.dir, "../target/release/commands_driver");
const posix = process.platform !== "win32";
const drivers: Driver[] = [];
const strays = new Set<number>();
let count = 0;
const cases = recordedCases(import.meta.path, { root });

interface Driver {
  ask(op: string, args?: unknown): Promise<any>;
  dataDir: string;
  stop(): Promise<void>;
}

function start(dataDir: string): Driver {
  mkdirSync(join(dataDir, ".state", "scripts"), { recursive: true });
  const argv = [BINARY];
  const env = { PATH: process.env.PATH!, HOME: dataDir, TOPICS_HOME: join(dataDir, "home"), DATA_DIR: dataDir, TZ: "UTC", LANG: "C.UTF-8" };
  const proc = Bun.spawn(argv, { cwd: dataDir, env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const reader = proc.stdout.getReader();
  let buffer = "";
  const next = async (): Promise<any> => {
    for (;;) {
      const at = buffer.indexOf("\n");
      if (at >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        if (line.startsWith("@@")) return JSON.parse(line.slice(2)).value;
        continue;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error("the driver ended");
      buffer += new TextDecoder().decode(value);
    }
  };
  const driver: Driver = {
    dataDir,
    ask(op, args = {}) {
      proc.stdin.write(`${JSON.stringify({ op, args })}\n`);
      proc.stdin.flush();
      return next();
    },
    async stop() {
      try { proc.stdin.end(); } catch { /* already closed */ }
      const timer = setTimeout(() => proc.kill("SIGKILL"), 5000);
      await proc.exited;
      clearTimeout(timer);
    },
  };
  drivers.push(driver);
  return driver;
}

/** The driver of one scenario, on its own copy of the fixture, under the name its answers are filed with. */
interface Scenario {
  name: string;
  rust: Driver;
}
function scenario(name: string, fixture?: (stateDir: string) => void): Scenario {
  const make = () => {
    const dir = join(root, `rust-${++count}`);
    mkdirSync(join(dir, ".state", "scripts"), { recursive: true });
    fixture?.(join(dir, ".state"));
    return start(dir);
  };
  const made: Scenario = { name, rust: make() };
  return made;
}

/** The driver's answer, its own folder written as `<dir>`. */
const answerOf = async (d: Driver, op: string, args: unknown): Promise<any> => JSON.parse(JSON.stringify(await d.ask(op, args) ?? null).replaceAll(d.dataDir, "<dir>"));
const hash = (v: unknown) => Bun.hash(JSON.stringify(v ?? null).replaceAll(root, "{{root}}")).toString(36);

/** Returns Bun's recorded answer and the driver's. `tell` takes out of both what only this run knows. */
async function both(at: Scenario, op: string, args: unknown = {}, tell: (v: any) => any = (v) => v): Promise<[any, any]> {
  const rust = tell(await answerOf(at.rust, op, args));
  const bun = cases.take(`${at.name}: ${op} ${hash(tell(args))}`);
  return [bun, rust];
}
async function same(at: Scenario, op: string, args: unknown = {}, tell?: (v: any) => any): Promise<any> {
  const [bun, rust] = await both(at, op, args, tell);
  expect(rust).toEqual(bun);
  return bun;
}

function sleeper(script = "exec sleep 60"): { pid: number; exited: Promise<number> } {
  const proc = Bun.spawn(["/bin/sh", "-c", script], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  strays.add(proc.pid);
  return proc;
}

afterAll(async () => {
  await Promise.all(drivers.map((d) => d.stop()));
  for (const pid of strays) { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } }
  rmSync(root, { recursive: true, force: true });
});

describe("the shape of the spawn and the reads that close a row", () => {
  test("argv of the three wrappers, byte for byte, on every platform", async () => {
    const sides = scenario("argv");
    for (const platform of ["linux", "darwin", "win32", "freebsd"]) {
      for (const capSeconds of [undefined, 0, -1, 0.4, 90.9]) {
        await same(sides, "argv", { platform, capSeconds, command: "echo \"a b\" > 'x y' && false\nexit 3", argv: ["bun", "run", "a b"], timeout: capSeconds ?? 12.7 });
      }
      await same(sides, "argv", { platform, command: "", argv: [], timeout: 0 });
    }
  });

  test("the exit code file, readable or not", async () => {
    const sides = scenario("exit code file");
    const path = join(root, "code");
    for (const content of ["0\n", "143", "  -1 \n", "", "1.5", "0x10", "abc", "1 2", "+1", "-", "007", "\uFEFF5\n"]) {
      writeFileSync(path, content);
      await same(sides, "exitCode", { path });
    }
    await same(sides, "exitCode", { path: join(root, "none") });
    await same(sides, "exitCode", { path: root });
  });

  test("when a command found dead at boot ended", async () => {
    const sides = scenario("ended while away");
    const exit = join(root, "ended.exit");
    const log = join(root, "ended.log");
    const at = (path: string, iso: string) => { writeFileSync(path, ""); utimesSync(path, new Date(iso), new Date(iso)); };
    rmSync(exit, { force: true });
    rmSync(log, { force: true });
    const cases = ["2026-03-04T05:06:07.008Z", "2030-01-01T00:00:00Z", "2026-03-04T07:06:07+02:00", "nonsense"];
    for (const startedAt of cases) await same_(startedAt);
    at(log, "2027-05-06T07:08:09.000Z");
    for (const startedAt of cases) await same_(startedAt);
    at(exit, "2026-09-09T09:09:09.000Z");
    for (const startedAt of cases) await same_(startedAt);
    async function same_(startedAt: string) {
      const [bun, rust] = await both(sides, "endedWhileAway", { exit, log, startedAt });
      // Bun throws on a start that is not a date and there is nothing newer.
      if (bun?.error) expect(rust).toBeNull();
      else expect(rust).toBe(bun);
    }
  });

  test.if(posix)("the working directory stays inside the project", async () => {
    const sides = scenario("working directory");
    const project = join(root, "project");
    mkdirSync(join(project, "sub/deeper"), { recursive: true });
    mkdirSync(join(root, "project-secret"), { recursive: true });
    writeFileSync(join(project, "file"), "");
    symlinkSync(join(root, "project-secret"), join(project, "out"));
    symlinkSync(join(project, "sub"), join(project, "in"));
    const cwds = [undefined, null, "", "  ", ".", " sub ", "sub/deeper", "sub/..", "..", "../..", "../project-secret", "out", "in", "file", "missing", "missing/..",
      join(project, "sub"), join(root, "project-secret"), "/", 3, true, {}, []];
    for (const cwd of cwds) await same(sides, "confine", cwd === undefined ? { root: project } : { root: project, cwd });
    await same(sides, "confine", { root: join(root, "no-project"), cwd: "." });
    await same(sides, "confine", { root: join(project, "file"), cwd: "." });
  });

  test("re-adoption needs the same start time, not only the pid", async () => {
    const sides = scenario("re-adoption");
    for (const [pid, pidLstart, live] of [[10, "a", "a"], [10, "a", "b"], [10, "a", null], [10, null, "a"], [10, "", ""], [null, "a", "a"], [0, "a", "a"], [-4, "a", "a"]]) {
      await same(sides, "readopt", { pid, pidLstart, live });
    }
  });
});

describe.if(posix)("process groups", () => {
  const groupsFile = (stateDir: string) => join(stateDir, "command-process-groups.json");
  const read = (d: Driver) => { try { return JSON.parse(readFileSync(groupsFile(join(d.dataDir, ".state")), "utf8")); } catch { return null; } };
  const row = (processId: string, pid: number, extra: object = {}) => ({ processId, ownerKey: "o", cardId: null, topicId: "t", pgid: pid, leaderPid: pid, leaderStartTime: "1", startedAt: "2026-01-01T00:00:00.000Z", ...extra });
  /** The registry file, as Bun left it at this point. */
  const sameFile = (at: Scenario) => {
    expect(read(at.rust)).toEqual(cases.take(`${at.name}: registry file`));
  };

  test("only well-formed rows are listed, and a bad registration is refused", async () => {
    const sides = scenario("listed rows", (dir) => writeFileSync(groupsFile(dir), JSON.stringify({ groups: [
      row("good", 5, { future: 1 }), row("nulls", 6, { topicId: null }), { processId: "short" }, row("neg", -1), row("frac", 1.5),
      row("nolstart", 7, { leaderStartTime: "" }), row("nocard", 8, { cardId: undefined }), null, 3, "x",
    ] })));
    await same(sides, "listGroups");
    await same(sides, "stopPath", { id: "a b/c?d=e é'(1)*!~" });
    expect(await same(sides, "register", row("bad", 0))).toEqual({ error: "invalid command process group" });
    await same(sides, "register", { ...row("mismatch", 9), leaderPid: 10 });
    await same(sides, "register", row("new", 11));
    await same(sides, "register", row("good", 12));
    sameFile(sides);
    await same(sides, "forget", { id: "nulls" });
    sameFile(sides);
    for (const torn of ["{", "[]", "{\"groups\":3}"]) {
      writeFileSync(groupsFile(join(sides.rust.dataDir, ".state")), torn);
      await same(sides, "listGroups");
    }
  });

  test("identity, liveness and capture of a real group", async () => {
    const sides = scenario("real group");
    const leader = sleeper();
    await Bun.sleep(100);
    /** The pid and the start time are this run's: named, so a wrong one still differs. */
    const named = (pid: number, name: string) => {
      // The start time as the system tells it: clock ticks of `/proc` on Linux, the text of `ps` elsewhere.
      let started = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)]).stdout.toString().trim();
      try { const stat = readFileSync(`/proc/${pid}/stat`, "utf8"); started = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[19]!; } catch { /* no procfs */ }
      return (v: any) => JSON.parse(JSON.stringify(v ?? null), (_key, value) => {
        if (value === pid) return `<${name}>`;
        if (started && value === started) return `<start of ${name}>`;
        return typeof value === "string" ? value.replace(new RegExp(`\\b${pid}\\b`, "g"), `<${name}>`) : value;
      });
    };
    const tell = named(leader.pid, "leader");
    await same(sides, "capture", { pid: leader.pid }, tell);
    await same(sides, "alive", { pgid: leader.pid }, tell);
    await same(sides, "alive", { pgid: 0 });
    await same(sides, "alive", { pgid: 999_999_99 });
    await same(sides, "capture", { pid: 999_999_99 });
    await same(sides, "capture", { pid: 0 });
    // A process that did not start its own group.
    const child = Bun.spawn(["sleep", "30"], { stdout: "ignore" });
    await same(sides, "capture", { pid: child.pid }, named(child.pid, "child"));
    child.kill("SIGKILL");
    await child.exited;
    process.kill(-leader.pid, "SIGKILL");
    await leader.exited;
    await same(sides, "forgetIfGone", { id: "never" });
  });

  async function closing(name: string, script: string, change: (r: any) => any = (r) => r): Promise<[any, any]> {
    const sides = scenario(name);
    const run = async (driver: Driver) => {
      const leader = sleeper(script);
      await Bun.sleep(150);
      const identity = await driver.ask("capture", { pid: leader.pid });
      expect(await driver.ask("register", change(row("g", leader.pid, { leaderStartTime: identity.startTime })))).toBe("ok");
      const closed = await driver.ask("close", { id: "g" });
      const registry = read(driver);
      const left = { groups: registry.groups.map((g: any) => ({ id: g.processId, stopFailed: g.stopFailed, retiring: g.retiringAt !== undefined })) };
      const alive = await driver.ask("alive", { pgid: leader.pid });
      try { process.kill(-leader.pid, "SIGKILL"); } catch { /* closed already */ }
      await leader.exited;
      return [closed, left, alive];
    };
    const rust = await run(sides.rust);
    return [cases.take(`${name}: closing`), rust];
  }

  test("a group that obeys TERM is closed and forgotten", async () => {
    const [bun, rust] = await closing("obeys TERM", "exec sleep 60");
    expect(rust).toEqual(bun);
    expect(bun[0]).toBe(true);
  });

  test("a group that ignores TERM gets SIGKILL after the grace", async () => {
    const [bun, rust] = await closing("ignores TERM", "trap '' TERM; exec sleep 60");
    expect(rust).toEqual(bun);
    expect(bun[0]).toBe(true);
  }, 60_000);

  test("a recycled leader is never signalled: stop failed, the group lives", async () => {
    const [bun, rust] = await closing("recycled leader", "exec sleep 60", (r) => ({ ...r, leaderStartTime: "1" }));
    expect(rust).toEqual(bun);
    expect(bun[0]).toBe(false);
    expect(bun[2]).toBe(true);
  });

  test("a group already gone is settled as stopped", async () => {
    const sides = scenario("already gone", (dir) => writeFileSync(groupsFile(dir), JSON.stringify({ groups: [row("g", 999_999_99)] })));
    expect(await same(sides, "close", { id: "g" })).toBe(true);
    sameFile(sides);
    await same(sides, "close", { id: "g" });
  });
});

describe("the registry of the previous life", () => {
  const base = { scriptName: "n", command: "c", projectPath: "/p", startedAt: "2026-01-01T00:00:00.000Z" };
  const cmd = (extra: object = {}) => ({ sessionKey: "s", topicId: "t", wake: true, ...extra });
  const dead = 999_999_99;
  function fixture(stateDir: string): void {
    const scripts = join(stateDir, "scripts");
    const log = (id: string, text: string) => writeFileSync(join(scripts, `${id}.log`), text);
    log("done", "one\ntwo\nhalf");
    log("ran", "a\n\u001b[31mred\u001b[0m\n");
    writeFileSync(join(scripts, "ran.exit"), "3\n");
    log("ok", "fine\n");
    writeFileSync(join(scripts, "ok.exit"), "0\n");
    log("capped", "x\n");
    writeFileSync(join(scripts, "capped.timeout"), "1");
    writeFileSync(join(scripts, "capped.exit"), "143\n");
    log("old", "swept\n");
    for (const name of ["ran.exit", "ran.log", "ok.exit", "ok.log", "capped.exit"]) utimesSync(join(scripts, name), new Date("2026-02-02T02:02:02Z"), new Date("2026-02-02T02:02:02Z"));
    writeFileSync(join(stateDir, "scripts.json"), JSON.stringify({
      recent: [
        { ...base, processId: "done", status: "done", pid: 5, exitCode: 0, completedAt: "2026-01-02T00:00:00.000Z" },
        { ...base, processId: "owed", status: "error", pid: 6, completedAt: "2026-01-02T00:00:00.000Z", source: "command", cmd: cmd({ closing: true }) },
      ],
      running: [
        { ...base, processId: "lost", status: "running", pid: dead },
        { ...base, processId: "lost-coded", status: "running", pid: dead, exitCode: 7, completedAt: "2026-01-03T00:00:00.000Z" },
        { ...base, processId: "ran", status: "running", pid: dead, source: "command", cmd: cmd() },
        { ...base, processId: "ok", status: "running", pid: dead, source: "command", cmd: cmd({ wake: false }) },
        { ...base, processId: "capped", status: "running", pid: dead, source: "command", cmd: cmd({ capMinutes: 1 }) },
        { ...base, processId: "stopped", status: "running", pid: dead, source: "command", cmd: cmd({ stopped: true }) },
        { ...base, processId: "person", status: "running", pid: dead, source: "command", cmd: cmd({ topicId: null, wake: false, origin: "person" }) },
        { ...base, processId: "job", status: "running", pid: dead, source: "command", cmd: cmd({ topicId: null, wake: false, origin: "job", job: { jobId: "j", runId: "r" } }) },
      ],
      ended: [{ processId: "long-gone", status: "done", exitCode: 0, startedAt: base.startedAt }],
    }));
  }
  /** Completion instants of rows closed now are this run's. */
  const stable = (lists: any) => JSON.parse(JSON.stringify(lists), (key, value) => (key === "completedAt" && typeof value === "string" && Date.now() - Date.parse(value) < 60_000 ? "<now>" : value));

  test("found dead, closed, kept, and written back", async () => {
    const sides = scenario("found dead", fixture);
    const [bun, rust] = await both(sides, "load", {}, stable);
    expect(rust).toEqual(bun);
    expect(bun.recent.length).toBeGreaterThan(8);
    await same(sides, "forgotten", { id: "long-gone" });
    await same(sides, "forgotten", { id: "never" });
    await same(sides, "awaiting");
    await same(sides, "wakeState", { session: "s" });
    await same(sides, "wakeState", { session: "s", own: "ran" });
    await same(sides, "wakeState", { session: "nobody" });
    await same(sides, "live", { topic: "t" });
    await same(sides, "owned");
    const [fileBun, fileRust] = await both(sides, "flush", {}, stable);
    expect(fileRust).toEqual(fileBun);
    const files = (d: Driver) => [...new Bun.Glob("*").scanSync(join(d.dataDir, ".state/scripts"))].sort();
    expect(files(sides.rust)).toEqual(cases.take("found dead: script files"));
  });

  test("a live pid with its start time is adopted and watched until it goes", async () => {
    const { rust: driver } = scenario("live pid");
    const startedAt = new Date().toISOString();
    const leader = sleeper();
    await Bun.sleep(100);
    const lstart = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(leader.pid)]).stdout.toString().trim();
    writeFileSync(join(driver.dataDir, ".state/scripts.json"), JSON.stringify({ running: [{ ...base, processId: "live", status: "running", startedAt, pid: leader.pid, pidLstart: lstart }] }));
    const before = await driver.ask("load");
    expect(before.running.map((r: any) => [r.processId, r.status, r.output])).toEqual([["live", "running", ["[server restarted: previous output lost]"]]]);
    process.kill(-leader.pid, "SIGKILL");
    await leader.exited;
    const after = await driver.ask("wait", { id: "live" });
    expect({ status: after.status, exitCode: after.exitCode ?? null }).toEqual({ status: "done", exitCode: null });
  }, 30_000);

  test("the list keeps ten ended rows, and a torn or absent file is an empty registry", async () => {
    const many = (dir: string) => writeFileSync(join(dir, "scripts.json"), JSON.stringify({
      running: Array.from({ length: 14 }, (_, i) => ({ ...base, processId: `r${i}`, status: "running", pid: dead, completedAt: base.startedAt })),
    }));
    const sides = scenario("ten ended rows", many);
    await same(sides, "load");
    await same(sides, "forgotten", { id: "r0" });
    await same(sides, "forgotten", { id: "r3" });
    for (const text of [undefined, "{", "[]", "{\"running\":5,\"recent\":{}}"]) {
      await same(scenario(`torn ${text ?? "absent"}`, text === undefined ? undefined : (dir) => writeFileSync(join(dir, "scripts.json"), text)), "load");
    }
  });

  test("the hooks of a closing group change the row and the frame the same way", async () => {
    const group = (processId: string) => ({ processId, ownerKey: "s", cardId: null, topicId: "t", pgid: 5, leaderPid: 5, leaderStartTime: "1", startedAt: base.startedAt });
    const sides = scenario("hooks", (dir) => writeFileSync(join(dir, "scripts.json"), JSON.stringify({
      recent: ["a", "b", "c"].map((id) => ({ ...base, processId: id, status: "done", pid: 5, exitCode: 0, completedAt: base.startedAt, source: "command", cmd: cmd({ wake: false }) })),
    })));
    await same(sides, "attach");
    await same(sides, "load");
    for (const [id, stopped] of [["a", undefined], ["a", false], ["b", undefined], ["b", true], ["c", false], ["missing", true]] as const) {
      const [bun, rust] = await both(sides, "hook", { group: group(id), stopped }, stable);
      expect(rust).toEqual(bun);
    }
  });

  test("appended output: pieces of lines, whole blocks, the written log", async () => {
    const sides = scenario("appended output", (dir) => writeFileSync(join(dir, "scripts.json"), JSON.stringify({
      recent: [{ ...base, processId: "s", status: "done", pid: 5, completedAt: base.startedAt }],
    })));
    await same(sides, "load");
    for (const [text, whole] of [["hel", false], ["lo\nwor", false], ["", false], ["ld\n\n", false], ["snapshot", true], ["é€\r12%\r99%", false]] as const) {
      await same(sides, "append", { id: "s", text, whole });
    }
    await Bun.sleep(100);
    const log = (d: Driver) => readFileSync(join(d.dataDir, ".state/scripts/s.log"), "utf8");
    expect(log(sides.rust)).toBe(cases.take("appended output: the written log"));
  });
});

describe.if(posix)("a command from start to end", () => {
  const cwd = join(root, "work");
  mkdirSync(cwd, { recursive: true });
  const trimmed = (row: any) => {
    const { processId: _a, pid: _b, startedAt: _c, completedAt: _d, ports: _e, ...rest } = row;
    return rest;
  };
  /** The wording of a missing command is the shell's, and the shell is the machine's. */
  const anyShell = (row: any) => ({ ...row, output: row.output.map((line: string) => line.replace(/^.*nosuchcommand_zz.*not found$/, "<shell>: nosuchcommand_zz: not found")) });
  async function run(sides: Scenario, args: object): Promise<[any, any]> {
    const one = async (driver: Driver) => {
      const started = await driver.ask("run", { cwd, session: "s", ...args });
      expect(started.processId).toBeString();
      return { started: { wake: started.wake, name: started.name }, row: anyShell(trimmed(await driver.ask("wait", { id: started.processId }))) };
    };
    const rust = await one(sides.rust);
    return [cases.take(`${sides.name}: run ${hash(args)}`), rust];
  }

  test("exit code, output and the row, for success and failure", async () => {
    const sides = scenario("exit codes");
    for (const command of ["echo hello; echo world >&2; exit 0", "printf 'a\\nb'; exit 3", "exit 7", "nosuchcommand_zz", "sleep 0.2 & echo left"]) {
      const [bun, rust] = await run(sides, { command, description: "d" });
      expect(rust).toEqual(bun);
    }
  }, 60_000);

  test("Stop ends the command and its children and the row says stopped", async () => {
    const sides = scenario("stop");
    const one = async (driver: Driver) => {
      const started = await driver.ask("run", { cwd, session: "s", command: "sleep 30 & sleep 30", topic: null });
      await Bun.sleep(500);
      await driver.ask("stop", { id: started.processId });
      const row = await driver.ask("wait", { id: started.processId });
      // How many «Terminated» lines the shell prints depends on which job it reaps first.
      return { ...trimmed(row), output: row.output.filter((line: string) => line !== "Terminated") };
    };
    const rust = await one(sides.rust);
    const bun = cases.take("stop: the row");
    expect(rust).toEqual(bun);
    expect(bun.stopped).toBe(true);
  }, 60_000);

  test("a scheduled command: stdin, stderr apart, its environment, its end told once", async () => {
    const sides = scenario("scheduled command");
    const one = async (driver: Driver) => {
      const out: any[] = [];
      for (const [argv, extra] of [
        [["/bin/sh", "-c", "cat; echo \"$TOPICS_JOB_ID $GREETING\"; echo bad >&2; exit 2"], { stdin: "in\n", env: { GREETING: "hi" }, timeoutSec: 30 }],
        [["/bin/sleep", "30"], { timeoutSec: 1 }],
      ] as const) {
        await driver.ask("listenJobs");
        const started = await driver.ask("job", { jobId: "j", runId: "r", argv, cwd, ...extra });
        const row = trimmed(await driver.ask("wait", { id: started.processId }));
        const ends = await driver.ask("jobEnds");
        const { processId: _, ...end } = ends.at(-1);
        out.push({ row, end, stderr: await driver.ask("stderr", { id: started.processId }) });
      }
      return out;
    };
    const rust = await one(sides.rust);
    const bun = cases.take<any[]>("scheduled command: outcomes");
    expect(rust).toEqual(bun);
    expect(bun[1].end.timedOut).toBe(true);
  }, 60_000);
});
