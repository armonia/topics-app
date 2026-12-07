#!/usr/bin/env bun
/**
 * One tick of the stuck-loop watchdog (server/lib/loop-watchdog.ts). A launchd
 * job runs it every minute (scripts/launchd/com.armonia.topics-server-watchdog.plist.in,
 * installed with `bun scripts/install-db-snapshot.ts --job server-watchdog`).
 *
 *   bun scripts/server-watchdog.ts            one tick
 *   bun scripts/server-watchdog.ts --dry-run  look only: exit 0 alive, 1 mute; writes no state
 *
 * Settings, all optional:
 *   TOPICS_SERVER_LABEL           launchd label of the server (default com.armonia.topics-server)
 *   TOPICS_WATCHDOG_ALERT_COMMAND shell command run once the server is back after a restart,
 *                                 with the sample path in $TOPICS_WATCHDOG_SAMPLE
 *   TOPICS_WATCHDOG_LOG_DIR       default ~/.topics/logs/server-watchdog
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readState } from "../server/services/daemon-state";
import { DEFAULT_WATCHDOG_CONFIG, watchdogTick, type WatchdogDeps, type WatchdogState } from "../server/lib/loop-watchdog";

const dryRun = process.argv.includes("--dry-run");
const logDir = process.env.TOPICS_WATCHDOG_LOG_DIR || join(homedir(), ".topics", "logs", "server-watchdog");
const label = process.env.TOPICS_SERVER_LABEL || "com.armonia.topics-server";
mkdirSync(logDir, { recursive: true });
const stateFile = join(logDir, "state.json");
const eventsFile = join(logDir, "events.log");

function run(cmd: string[], timeoutMs: number): number {
  const r = spawnSync(cmd[0]!, cmd.slice(1), { stdio: "ignore", timeout: timeoutMs });
  return r.status ?? 124;
}

const deps: WatchdogDeps = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  async request(method, path, timeoutMs) {
    const state = readState();
    const port = state?.port ?? Number(process.env.PORT ?? 3333);
    const t0 = Date.now();
    try {
      const res = await fetch(`https://127.0.0.1:${port}${path}`, {
        method,
        headers: state?.token ? { authorization: `Bearer ${state.token}` } : {},
        signal: AbortSignal.timeout(timeoutMs),
        // The local certificate is self-signed.
        tls: { rejectUnauthorized: false },
      } as RequestInit);
      return { status: res.status, info: `${Date.now() - t0} ms` };
    } catch (err) {
      return { status: null, info: String((err as Error).message ?? err).slice(0, 80) };
    }
  },
  serverPid() {
    const pid = readState()?.pid ?? 0;
    if (pid && deps.pidAlive(pid)) return pid;
    const port = readState()?.port ?? 3333;
    const out = spawnSync("/usr/sbin/lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8", timeout: 10_000 });
    return Number(String(out.stdout ?? "").split("\n")[0]) || 0;
  },
  pidAlive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "EPERM";
    }
  },
  kill9: (pid) => process.kill(pid, "SIGKILL"),
  async takeSample(pid) {
    if (process.platform !== "darwin") return null;
    const path = join(logDir, `sample-${new Date().toISOString().replace(/[:.]/g, "-")}-pid${pid}.txt`);
    // Header: process state (U = waiting in the kernel) and network mounts, the usual causes of a frozen loop.
    const ps = spawnSync("/bin/ps", ["-o", "pid,stat,etime,time,%cpu,command", "-p", String(pid)], { encoding: "utf8", timeout: 10_000 }).stdout;
    const mounts = String(spawnSync("/sbin/mount", { encoding: "utf8", timeout: 10_000 }).stdout ?? "")
      .split("\n").filter((l) => !l.startsWith("/dev")).join("\n");
    const files = spawnSync("/usr/sbin/lsof", ["-nP", "-p", String(pid)], { encoding: "utf8", timeout: 30_000 }).stdout;
    writeFileSync(path, `# ps\n${ps}\n# mounts outside /dev\n${mounts}\n# open files\n${files}\n\n`);
    run(["/usr/bin/sample", String(pid), "10", "-mayDie", "-file", `${path}.sample`], 70_000);
    if (existsSync(`${path}.sample`)) {
      appendFileSync(path, readFileSync(`${path}.sample`, "utf8"));
      unlinkSync(`${path}.sample`);
    }
    return path;
  },
  async forceRestart() {
    if (process.platform !== "darwin") return 127;
    return run(["/bin/launchctl", "kickstart", "-k", `gui/${process.getuid?.() ?? 0}/${label}`], 60_000);
  },
  async alert(sample) {
    const cmd = process.env.TOPICS_WATCHDOG_ALERT_COMMAND;
    if (!cmd) return;
    spawnSync("/bin/sh", ["-c", cmd], { stdio: "ignore", timeout: 60_000, env: { ...process.env, TOPICS_WATCHDOG_SAMPLE: sample ?? "" } });
  },
  loadState() {
    try {
      return JSON.parse(readFileSync(stateFile, "utf8")) as WatchdogState;
    } catch {
      return {};
    }
  },
  saveState(st) {
    writeFileSync(`${stateFile}.tmp`, JSON.stringify(st));
    renameSync(`${stateFile}.tmp`, stateFile);
  },
  log(line) {
    const text = `${new Date().toISOString()} ${line}`;
    if (dryRun) console.log(text);
    else appendFileSync(eventsFile, `${text}\n`);
  },
};

// A second tick that overlaps the first would double the restart: the lock file decides.
// A lock older than ten minutes belongs to a tick that died, so it is taken over.
const lockPath = join(logDir, ".lock");
if (!dryRun) {
  try {
    closeSync(openSync(lockPath, "wx"));
  } catch {
    if (Date.now() - statSync(lockPath).mtimeMs < 10 * 60_000) process.exit(0);
    writeFileSync(lockPath, "");
  }
}
try {
  process.exitCode = await watchdogTick(DEFAULT_WATCHDOG_CONFIG, deps, dryRun);
} finally {
  if (!dryRun) unlinkSync(lockPath);
}
