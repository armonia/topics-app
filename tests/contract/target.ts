/**
 * The server under contract. The suite is black box: it talks HTTP and
 * WebSocket and imports nothing from `server/`.
 *
 * Which server: `TOPICS_CONTRACT_SERVER_CMD`, a JSON array run from the repository
 * root. Default: the Rust server of `server-rs/target/release`, serving alone. Whatever it is, it gets the environment below and must listen
 * on `PORT`, over IPv4 on every interface.
 */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

export const REPO = resolve(import.meta.dir, "../..");

const CLI_STUBS = ["claude", "codex", "opencode", "kimi", "gemini", "muse"];
const INHERITED = /^(PATH|TMPDIR|LANG|LC_\w+|TERM|USER|LOGNAME|SystemRoot|ComSpec)$/;

/** The certificate of a TLS run is its own. */
export const anyCertificate = { tls: { rejectUnauthorized: false } } as RequestInit;

export async function freeTcpPort(): Promise<number> {
  return freePort();
}

/**
 * The run that turns the Rust front on in its command (`server-rs.yml`). The
 * server then answers with the front's health row and problem type too, which
 * the golden, recorded with the switch off, does not have.
 */
export const rustFrontSwitchedOn = (process.env.TOPICS_CONTRACT_SERVER_CMD ?? "").includes('"TOPICS_RUST_FRONT=1"');

export interface Target {
  base: string;
  port: number;
  wsBase: string;
  /** The same server reached from a non-loopback address: what a phone on the LAN sees. */
  lanBase: string | null;
  home: string;
  dataDir: string;
  appDataDir: string;
  daemonToken(): string;
  /** Everything the server has printed so far: which process said what. */
  log(): string;
  /** The process the command started. */
  pid: number;
  /** Runs the same command again with the same environment: a supervisor's restart. */
  relaunch(): number;
  /** Kills the server with every process it started, runs it again, and waits for it to answer. `between` runs while it is down. */
  restart(between?: () => void): Promise<void>;
  stop(): Promise<void>;
}

/**
 * A port below every system's ephemeral range (Linux starts at 32768, macOS and
 * Windows at 49152), and never the same one twice. A port asked to the kernel
 * can be handed out again, to the next call or to an outgoing connection, before
 * the server under test binds it: "address already in use" in CI.
 */
const handedOut = new Set<number>();

async function freePort(): Promise<number> {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * 10_000);
    if (handedOut.has(port)) continue;
    const free = await new Promise<boolean>((done) => {
      const probe = createServer();
      probe.on("error", () => done(false));
      probe.listen(port, "0.0.0.0", () => probe.close(() => done(true)));
    });
    if (!free) continue;
    handedOut.add(port);
    return port;
  }
}

export function lanAddress(): string | null {
  for (const list of Object.values(networkInterfaces())) {
    const found = list?.find((a) => a.family === "IPv4" && !a.internal);
    if (found) return found.address;
  }
  return null;
}

/** A fixture bundle for the static routes: the suite does not depend on building the client. */
function writePublic(dir: string): void {
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "index.html"), "<!doctype html><html><head><title>contract</title></head><body>shell</body></html>\n");
  writeFileSync(join(dir, "assets/index-C0ntract.js"), `console.log("contract bundle");\n`.repeat(50));
  writeFileSync(join(dir, "manifest.json"), `{"name":"contract"}\n`);
}

export interface TargetOptions {
  /** Extra environment for the server. */
  env?: Record<string, string>;
  /** Writes what the server has to find in its home at boot. */
  prepareHome?: (home: string) => void;
  /**
   * Listen beyond loopback too, for the cases that call as another machine does
   * (`lanBase`). Without it the server is reachable from this machine only.
   */
  lan?: boolean;
  /** TLS on, with a certificate made for this run. Needs `openssl`. */
  tls?: boolean;
}

export async function startTarget(options: TargetOptions = {}): Promise<Target> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "contract-")));
  const home = join(root, "home");
  const dataDir = join(root, "data");
  const publicDir = join(root, "public");
  for (const dir of [home, dataDir, join(home, ".local/bin"), join(home, ".claude"), join(home, "projects")]) mkdirSync(dir, { recursive: true });
  writePublic(publicDir);
  options.prepareHome?.(home);
  // Every agent CLI is a stub: what the machine has installed must not show in an
  // answer, and a turn run by a real one would be a test of the model.
  const bin = join(home, ".local/bin");
  for (const name of CLI_STUBS) {
    writeFileSync(join(bin, name), `#!/bin/sh\ncase "$1" in --version|-v) echo "2.1.220-contract-stub";; *) exit 0;; esac\n`);
    chmodSync(join(bin, name), 0o755);
  }

  const certificateDir = join(root, "certs");
  if (options.tls) {
    mkdirSync(certificateDir);
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=localhost",
      "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1", "-keyout", join(certificateDir, "key.pem"), "-out", join(certificateDir, "fullchain.pem")], { stdio: "ignore" });
  }
  const port = await freePort();
  // An allow list: a key or a switch exported by the caller would change the answers.
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => INHERITED.test(name)));
  const command = JSON.parse(process.env.TOPICS_CONTRACT_SERVER_CMD ?? `["env","TOPICS_RUST_SOLO=1","server-rs/target/release/topics-server-rs"]`) as string[];
  /**
   * A run cut halfway never calls `stop`, and the server is in a group of its
   * own: this watcher ends that group once the test process is gone, and leaves
   * with the group otherwise. Windows has no groups and no watcher.
   */
  const endWithThisRun = (server: ChildProcess): ChildProcess => {
    if (process.platform !== "win32") {
      const watch = 'while kill -0 "$1" 2>/dev/null; do kill -s 0 -- "-$2" 2>/dev/null || exit 0; sleep 1; done; kill -s TERM -- "-$2" 2>/dev/null || exit 0; sleep 10; kill -s KILL -- "-$2" 2>/dev/null';
      spawn("sh", ["-c", watch, "watch", String(process.pid), String(server.pid)], { detached: true, stdio: "ignore" }).unref();
    }
    return server;
  };
  const launch = (): ChildProcess => endWithThisRun(spawn(command[0]!, command.slice(1), {
    cwd: REPO,
    // A group of its own to be ended by; on Windows that would also lose its output.
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...clean,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      SHELL: "/bin/sh",
      TZ: "UTC",
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_DATA_HOME: join(home, ".local/share"),
      TOPICS_HOME: join(root, "topics-home"),
      TOPICS_TOOLING_DIR: join(root, "tooling"),
      APP_DATA_DIR: join(root, "app-data"),
      DATA_DIR: dataDir,
      TOPICS_PUBLIC_DIR: publicDir,
      PORT: String(port),
      BUN_PORT: String(port),
      SERVER_HOST: options.lan ? "0.0.0.0" : "127.0.0.1",
      ...(options.tls ? { TOPICS_TLS_DIR: certificateDir } : { NO_TLS: "1" }),
      TOPICS_E2E: "1",
      TOPICS_AUTOMATION_GATE: "off",
      // One answer on every machine: a loaded runner would hold a heavy slot back.
      TOPICS_HEAVY_SLOT_PRESSURE: "off",
      TOPICS_LIVE_TERMINAL_APP: "0",
      TOPICS_PTY_SOCKET: `/tmp/contract-pty-${port}.sock`,
      TOPICS_AI_BRIDGE_SOCKET: `/tmp/contract-ai-${port}.sock`,
      TOPICS_TMUX_SOCKET: join(root, "tmux.sock"),
      CLAUDE_BIN: join(bin, "claude"),
      CODEX_BIN: join(bin, "codex"),
      KIMI_BIN: join(bin, "kimi"),
      MUSE_BIN: join(bin, "muse"),
      // Nothing in the suite may reach a model API, whatever the caller exports.
      ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
      ...options.env,
    },
  }));
  const child = launch();
  const relaunched: ChildProcess[] = [];
  let log = "";
  const drain = (process: ChildProcess) => {
    process.stdout!.on("data", (chunk) => { log += chunk; });
    process.stderr!.on("data", (chunk) => { log += chunk; });
  };
  drain(child);

  const scheme = options.tls ? "https" : "http";
  const base = `${scheme}://127.0.0.1:${port}`;
  const stop = async () => {
    const exited = child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise<void>((done) => child.once("exit", () => done()));
    const groups = [child, ...relaunched].map((c) => -c.pid!);
    // Windows has no process groups: each tree is ended while its root still names it.
    if (process.platform === "win32") for (const one of [child, ...relaunched]) try { execFileSync("taskkill", ["/pid", String(one.pid), "/T", "/F"], { stdio: "ignore" }); } catch { /* already gone */ }
    for (const group of groups) try { process.kill(group, "SIGTERM"); } catch { /* already gone */ }
    await Promise.race([exited, Bun.sleep(15_000)]);
    for (const group of groups) try { process.kill(group, "SIGKILL"); } catch { /* already gone */ }
    // Detached daemons left the group: they are the processes that name this run's sockets.
    const daemons = `contract-(pty|ai)-${port}\\.sock`;
    try {
      if (process.platform === "win32") execFileSync("powershell", ["-NoProfile", "-Command", `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match '${daemons}' -and $_.ProcessId -ne $PID } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`], { stdio: "ignore" });
      else execFileSync("pkill", ["-KILL", "-f", daemons], { stdio: "ignore" });
    } catch { /* none, or nothing to look with */ }
    // The sockets and their pid and log files live in /tmp, outside `root`: a daemon killed outright leaves them.
    for (const kind of ["pty", "ai"]) for (const ext of ["sock", "pid", "log"]) rmSync(`/tmp/contract-${kind}-${port}.${ext}`, { force: true });
    // A process that outlived its tree still holds a file there: Windows refuses the removal.
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch (err) { if (process.platform !== "win32") throw err; }
  };

  const relaunch = (): number => {
    const next = launch();
    drain(next);
    relaunched.push(next);
    return next.pid!;
  };
  const answers = () => fetch(`${base}/api/topics`, anyCertificate).then((r) => r.ok || r.status === 501, () => null);
  const restart = async (between?: () => void) => {
    const pid = (relaunched.at(-1) ?? child).pid!;
    // taskkill exits non-zero when one process of the tree is already gone: the
    // wait below is what says the server stopped.
    if (process.platform === "win32") try { execFileSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" }); } catch { /* see above */ }
    else process.kill(-pid, "SIGKILL");
    const gone = Date.now() + 15_000;
    while ((await answers()) !== null) {
      if (Date.now() > gone) throw new Error("the server did not stop");
      await Bun.sleep(100);
    }
    between?.();
    relaunch();
    const back = Date.now() + 90_000;
    while (!(await answers())) {
      if (Date.now() > back) throw new Error(`the server did not come back:\n${log.slice(-4000)}`);
      await Bun.sleep(150);
    }
  };

  const stateFile = join(root, "topics-home/daemon-state.json");
  const deadline = Date.now() + 90_000;
  for (;;) {
    try {
      const answer = await fetch(`${base}/api/topics`, anyCertificate);
      // 501: the Rust server without Bun is up, and this route is not wired yet. Its cases must run all the same.
      if (answer.ok || answer.status === 501) {
        // The state file follows the open port by some milliseconds: a first case that wants the token found nothing (27/12, a merge group).
        for (const until = Date.now() + 5_000; !existsSync(stateFile) && Date.now() < until;) await Bun.sleep(20);
        break;
      }
    } catch { /* not listening yet */ }
    if (child.exitCode !== null || Date.now() > deadline) {
      await stop();
      throw new Error(`the server under contract did not answer (${command.join(" ")}):\n${log.slice(-4000)}`);
    }
    await Bun.sleep(150);
  }

  const lan = options.lan ? lanAddress() : null;
  return {
    base,
    port,
    wsBase: `${options.tls ? "wss" : "ws"}://127.0.0.1:${port}`,
    lanBase: lan ? `${scheme}://${lan}:${port}` : null,
    home,
    dataDir,
    appDataDir: join(root, "app-data"),
    daemonToken: () => (JSON.parse(readFileSync(stateFile, "utf8")) as { token: string }).token,
    stop,
    log: () => log,
    pid: child.pid!,
    relaunch,
    restart,
  };
}
