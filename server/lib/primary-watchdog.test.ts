/**
 * The guardian of the primary (track T14, MACHINE-18): pings to systemd from the event loop, the
 * external check that alerts, and start-prod.sh killing a frozen server.
 * @covers MACHINE-18
 */
import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import {
  ALERT_REPEAT_MS, WIDE_WATCHDOG_MICROS, alertFor, checkPrimary, parseWatchdogConfig, serviceWatchdog, unixAddress,
} from "./primary-watchdog";

const ROOT = resolve(import.meta.dir, "../..");
const dirs: string[] = [];
const procs: Array<{ kill(signal?: number | NodeJS.Signals): void }> = [];
afterEach(() => {
  for (const p of procs.splice(0)) p.kill("SIGKILL");
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "primary-watchdog-"));
  dirs.push(dir);
  return dir;
}
async function until(cond: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(50);
  }
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe("pings to systemd", () => {
  function fake() {
    const sent: string[] = [];
    let tick: (() => void) | null = null;
    let period = 0;
    const env: Record<string, string | undefined> = { NOTIFY_SOCKET: "/run/x", WATCHDOG_USEC: "30000000", WATCHDOG_PID: "1" };
    const watchdog = serviceWatchdog(env, {
      notifier: () => (state) => { sent.push(state); return true; },
      every: (fn, ms) => { tick = fn; period = ms; return { stop: () => { tick = null; } }; },
    });
    return { sent, env, watchdog, tick: () => tick?.(), period: () => period };
  }

  it("says nothing until armed, then narrows the window and pings three times inside it", () => {
    const f = fake();
    expect(f.sent).toEqual([]);
    f.watchdog.arm();
    f.tick();
    expect(f.sent).toEqual(["WATCHDOG_USEC=30000000", "WATCHDOG=1", "WATCHDOG=1"]);
    expect(f.period()).toBe(10_000);
  });

  it("on the way out stops pinging and widens the window for the next boot", () => {
    const f = fake();
    f.watchdog.arm();
    f.watchdog.disarm();
    f.tick();
    expect(f.sent.at(-1)).toBe(`WATCHDOG_USEC=${WIDE_WATCHDOG_MICROS}`);
  });

  it("leaves no watchdog variable for the children to inherit", () => {
    expect(fake().env).toEqual({});
  });

  it("is silent outside a unit with WatchdogSec", () => {
    let built = 0;
    const w = serviceWatchdog({ NOTIFY_SOCKET: "/run/x" }, { notifier: () => { built++; return null; } });
    w.arm();
    expect(built).toBe(0);
  });

  it("writes abstract and path socket names as systemd does", () => {
    expect(unixAddress("@abc")!.bytes[2]).toBe(0);
    expect(unixAddress("@abc")!.length).toBe(6);
    expect(unixAddress("/a")!.length).toBe(5);
    expect(unixAddress("x".repeat(200))).toBeNull();
  });

  it.skipIf(process.platform !== "linux")("reaches a real datagram socket, and only while the loop turns", async () => {
    const dir = tmp();
    const socket = join(dir, "notify.sock");
    const got = join(dir, "got");
    const receiver = Bun.spawn(["python3", "-I", "-c",
      "import socket,sys\ns=socket.socket(socket.AF_UNIX,socket.SOCK_DGRAM)\ns.bind(sys.argv[1])\nf=open(sys.argv[2],'w')\nwhile True:\n f.write(s.recv(256).decode()+'\\n'); f.flush()",
      socket, got]);
    procs.push(receiver);
    await until(() => existsSync(socket));
    const server = Bun.spawn([process.execPath, "-e",
      `import { serviceWatchdog } from ${JSON.stringify(join(import.meta.dir, "primary-watchdog.ts"))};
       serviceWatchdog(process.env).arm();
       setInterval(() => {}, 1000);`,
    ], { env: { ...process.env, NOTIFY_SOCKET: socket, WATCHDOG_USEC: "600000" } });
    procs.push(server);
    const pings = () => (existsSync(got) ? readFileSync(got, "utf8").split("\n").filter((l) => l === "WATCHDOG=1").length : 0);
    await until(() => pings() >= 3);
    server.kill("SIGSTOP");
    await Bun.sleep(300);
    const frozen = pings();
    await Bun.sleep(700);
    expect(pings()).toBe(frozen);
  });
});

describe("the external check", () => {
  const healthy = { query: async () => ({ status: 200, body: { db: "ok" } }), unitActive: async () => true };

  it("is quiet when the database answers and the units run", async () => {
    expect(await checkPrimary(["a.service"], healthy)).toEqual([]);
  });

  it("names a missing unit, a refused connection and an answer without a database read", async () => {
    expect(await checkPrimary(["a.service"], { ...healthy, unitActive: async () => false })).toEqual(["unit a.service is not active"]);
    expect(await checkPrimary([], { ...healthy, query: async () => { throw new Error("refused"); } })).toEqual(["the server does not answer: refused"]);
    expect(await checkPrimary([], { ...healthy, query: async () => ({ status: 200, body: {} }) })).toHaveLength(1);
  });

  it("says nothing for a single failed round, as in a restart for an update", () => {
    const once = alertFor(["x"], null, 0);
    expect(once.message).toBeNull();
    const clean = alertFor([], once.memory, 60_000);
    expect(clean.message).toBeNull();
    expect(alertFor(["x"], clean.memory, 120_000).message).toBeNull();
  });

  it("alerts on the second failed round, again after an hour, and says when it is over", () => {
    const first = alertFor(["x"], alertFor(["x"], null, -60_000).memory, 0);
    expect(first.message).toBe("Primary: x");
    expect(alertFor(["y"], first.memory, 60_000).message).toBe("Primary: y");
    expect(alertFor(["x"], first.memory, 60_000).message).toBeNull();
    expect(alertFor(["x"], first.memory, ALERT_REPEAT_MS).message).toBe("Primary: x");
    expect(alertFor([], first.memory, 60_000).message).toBe("Primary is healthy again");
    expect(alertFor([], null, 0).message).toBeNull();
  });

  it("refuses a config without an alert command", () => {
    expect(() => parseWatchdogConfig({ url: "u", stateFile: "s", units: [], alert: [] })).toThrow("alert");
    expect(parseWatchdogConfig(JSON.parse(readFileSync(join(ROOT, "deploy/primary/watchdog.example.json"), "utf8"))).units).toContain("topics.service");
  });

  it("a frozen server and a missing unit end in a non-zero exit, and in an alert on the second round", async () => {
    const dir = tmp();
    const port = join(dir, "port");
    const server = Bun.spawn([process.execPath, "-e",
      `const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ db: "ok" }) });
       require("fs").writeFileSync(${JSON.stringify(port)}, String(s.port));`,
    ]);
    procs.push(server);
    await until(() => existsSync(port) && readFileSync(port, "utf8") !== "");
    server.kill("SIGSTOP");
    writeFileSync(join(dir, "state.json"), JSON.stringify({ token: "0".repeat(64) }));
    const alert = join(dir, "alert");
    writeFileSync(alert, `#!/bin/sh\nprintf '%s\\n' "$1" >> "${join(dir, "sent")}"\n`);
    chmodSync(alert, 0o755);
    const config = join(dir, "watchdog.json");
    writeFileSync(config, JSON.stringify({
      url: `http://127.0.0.1:${readFileSync(port, "utf8")}/__daemon/healthz?query=1`,
      stateFile: join(dir, "state.json"),
      units: ["no-such-unit-for-this-test.service"],
      alert: [alert],
    }));
    const round = () => Bun.spawn([process.execPath, join(ROOT, "scripts/primary-watchdog.ts"), config], { stderr: "pipe" }).exited;
    expect(await round()).toBe(1);
    expect(existsSync(join(dir, "sent"))).toBe(false);
    expect(await round()).toBe(1);
    const sent = readFileSync(join(dir, "sent"), "utf8");
    expect(sent).toContain("the server does not answer");
    expect(sent).toContain("no-such-unit-for-this-test.service is not active");
  }, 60_000);
});

describe("the unit's watchdog window", () => {
  it("never goes under 300 s: the primary switch blocks the loop for more than a minute", () => {
    const conf = readFileSync(join(ROOT, "deploy/primary/topics-watchdog.conf"), "utf8");
    const values = [...conf.matchAll(/^WatchdogSec=(.*)$/gm)].map((m) => m[1]!);
    expect(values).toHaveLength(1);
    expect(Number(values[0])).toBeGreaterThanOrEqual(300);
  });
});

describe("primary-update.sh", () => {
  /** A checkout one commit behind origin/main, with fake `bun` and `curl` that write down what they got. */
  function checkout(bunExit: number) {
    const dir = tmp();
    const repo = join(dir, "repo");
    const bin = join(dir, "bin");
    const home = join(dir, "home");
    for (const d of [bin, home]) mkdirSync(d, { recursive: true });
    const env = {
      PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`, HOME: home, TOPICS_HOME: home,
      GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
    };
    const git = (cwd: string, ...args: string[]) => {
      const run = Bun.spawnSync(["git", "-C", cwd, ...args], { env });
      if (run.exitCode !== 0) throw new Error(run.stderr.toString());
      return run.stdout.toString().trim();
    };
    // The origin is a repository of its own: the script fetches its main.
    const origin = join(dir, "origin");
    mkdirSync(join(origin, "scripts"), { recursive: true });
    git(origin, "init", "--quiet", "--initial-branch=main");
    writeFileSync(join(origin, "scripts/primary-update.sh"), readFileSync(join(ROOT, "scripts/primary-update.sh")), { mode: 0o755 });
    git(origin, "add", "-A");
    git(origin, "commit", "--quiet", "-m", "one");
    git(dir, "clone", "--quiet", origin, repo);
    const before = git(repo, "rev-parse", "HEAD");
    git(origin, "commit", "--quiet", "--allow-empty", "-m", "two");
    const next = git(origin, "rev-parse", "HEAD");
    writeFileSync(join(home, "daemon-state.json"), JSON.stringify({ token: "ab12".repeat(16) }));
    writeFileSync(join(bin, "bun"), `#!/bin/sh\nexit ${bunExit}\n`, { mode: 0o755 });
    writeFileSync(join(bin, "curl"), `#!/bin/sh\necho "$@" > "${join(dir, "argv")}"\ncat > "${join(dir, "stdin")}"\n`, { mode: 0o755 });
    const run = () => Bun.spawn(["bash", join(repo, "scripts/primary-update.sh"), next], { env, stdout: "pipe", stderr: "pipe" }).exited;
    const head = () => git(repo, "rev-parse", "HEAD");
    return { dir, head, before, next, run };
  }

  it("asks for the restart with the token on stdin, never on the command line", async () => {
    const c = checkout(0);
    expect(await c.run()).toBe(0);
    expect(c.head()).toBe(c.next);
    expect(readFileSync(join(c.dir, "argv"), "utf8")).not.toContain("ab12");
    expect(readFileSync(join(c.dir, "stdin"), "utf8")).toBe(`Authorization: Bearer ${"ab12".repeat(16)}\n`);
  });

  it("goes back to the previous commit, and restarts nothing, when bun install fails", async () => {
    const c = checkout(1);
    expect(await c.run()).toBe(1);
    expect(c.head()).toBe(c.before);
    expect(existsSync(join(c.dir, "argv"))).toBe(false);
  });
});

describe("start-prod.sh on the watchdog's SIGABRT", () => {
  // The trap and the widening, run as written, around a child that stands for the frozen server.
  const lines = readFileSync(join(ROOT, "scripts/start-prod.sh"), "utf8").split("\n");
  const from = lines.findIndex((l) => l.startsWith("on_watchdog() {"));
  const to = lines.findIndex((l) => l === "widen_watchdog");
  const block = lines.slice(from, to + 1).join("\n");

  it("kills the stopped server and leaves, so the unit restarts on a free lock", async () => {
    expect(from).toBeGreaterThan(0);
    const dir = tmp();
    const pidFile = join(dir, "pid");
    const supervisor = Bun.spawn(["bash", "-c",
      `${block}\nsleep 60 &\nSERVER_PID=$!\nkill -STOP "$SERVER_PID"\necho "$SERVER_PID" > "${pidFile}"\nwait "$SERVER_PID"`,
    ], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
    procs.push(supervisor);
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "");
    const pid = Number(readFileSync(pidFile, "utf8"));
    // A stopped orphan outlives its parent: without the trap it must still be cleaned up.
    procs.push({ kill: () => { if (alive(pid)) process.kill(pid, "SIGKILL"); } });
    supervisor.kill("SIGABRT");
    expect(await supervisor.exited).toBe(70);
    await until(() => !alive(pid));
  });

  it("widens the window before every launch", () => {
    const loop = lines.findIndex((l) => l.includes('while [ "$SHUTTING_DOWN" != 1 ]'));
    expect(lines[loop + 1]!.trim()).toBe("widen_watchdog");
  });
});
