#!/usr/bin/env node
/**
 * start-test-server.win.mjs - the Windows twin of `scripts/start-test-server.sh`.
 *
 * WHY A SECOND FILE AND NOT GIT-BASH. Running the `.sh` through
 * `C:\Program Files\Git\bin\bash.exe` looks cheaper and is not: the caller hands
 * DATA_DIR down as a Windows path (`C:\Users\...\Temp\topics-test-data-13334`),
 * and inside bash every backslash in it is an escape. `mkdir -p "$DATA_DIR"`
 * then creates a single file whose NAME is the whole path, the server writes its
 * database somewhere else entirely, and the bench spends the run comparing two
 * directories that were never the same one. The launcher is the one place where
 * the two operating systems genuinely disagree, so it is the one place that gets
 * two files.
 *
 * WHAT IT DOES NOT DO. It does not restate the environment: BUN_PORT, DATA_DIR,
 * TOPICS_HOME, APP_DATA_DIR, the bridge endpoints, TOPICS_E2E and the rest come
 * from `testServerEnv()` in tests/e2e/helpers/test-server.ts, which stays the
 * single list for both platforms. This file only fills the gaps for someone who
 * runs it by hand, creates the directories, plants the `claude` stub and execs
 * the server. Every explanation of WHY a variable exists lives in the `.sh` and
 * in `testServerEnv()`; duplicating it here would guarantee the two copies
 * diverge.
 *
 * Run by hand:
 *   node scripts/start-test-server.win.mjs
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The server program: the one the caller names, else built here, before HOME moves. */
function serverProgram() {
  if (process.env.TOPICS_TEST_SERVER_BIN) return process.env.TOPICS_TEST_SERVER_BIN;
  const manifest = join(REPO_ROOT, "server-rs", "Cargo.toml");
  const built = spawnSync("cargo", ["build", "--release", "--manifest-path", manifest, "--bin", "topics-server-rs"], { stdio: "inherit" });
  if (built.status !== 0) process.exit(built.status ?? 1);
  return join(process.env.CARGO_TARGET_DIR || join(REPO_ROOT, "server-rs", "target"), "release", "topics-server-rs.exe");
}
const program = serverProgram();

const port = process.env.BUN_PORT || "13334";
const defaultDataDir = join(
  tmpdir(),
  port === "13334" ? "topics-test-data" : `topics-test-data-${port}`,
);
const dataDir = process.env.DATA_DIR || defaultDataDir;
const home = join(dataDir, ".home");

const env = {
  ...process.env,
  BUN_PORT: port,
  DATA_DIR: dataDir,
  TOPICS_HOME: process.env.TOPICS_HOME || join(dataDir, ".topics-home"),
  APP_DATA_DIR: process.env.APP_DATA_DIR || join(dataDir, ".app-data"),
  // Both names: `os.homedir()` reads USERPROFILE on Windows, while a good deal
  // of this codebase (and every dependency written for POSIX first) reads HOME.
  // Setting only one of them isolates half the reads, which is the worst of the
  // two outcomes because it looks isolated.
  HOME: home,
  USERPROFILE: home,
  TOPICS_PTY_SOCKET: process.env.TOPICS_PTY_SOCKET || `\\\\.\\pipe\\topics-pty-bridge-e2e-${port}`,
  TOPICS_AI_BRIDGE_SOCKET:
    process.env.TOPICS_AI_BRIDGE_SOCKET || `\\\\.\\pipe\\topics-ai-bridge-e2e-${port}`,
  TOPICS_E2E: process.env.TOPICS_E2E || "1",
  TOPICS_RUST_SOLO: "1",
  // Loopback only, and a name of its own: see start-test-server.sh.
  SERVER_HOST: process.env.TOPICS_TEST_SERVER_HOST || "127.0.0.1",
  TOPICS_FRONT_ROOT: REPO_ROOT,
  TOPICS_PUBLIC_DIR: process.env.TOPICS_PUBLIC_DIR || "",
};

for (const dir of [dataDir, env.TOPICS_HOME, env.APP_DATA_DIR, home]) {
  mkdirSync(dir, { recursive: true });
}

/**
 * The `claude` stub, same contract as the one the `.sh` writes inline: answers
 * `--version`, ends the turn when the chat runtime passes `--print`, and stays
 * alive otherwise because a terminal session that exits within three seconds is
 * deleted by the server as a failed launch.
 *
 * Two files instead of one because a `.cmd` is what `resolveClaudeBin()` probes
 * for on Windows (server/lib/claude-bin.ts), while the behaviour is far easier
 * to get right in JavaScript than in batch.
 */
const binDir = join(home, ".local", "bin");
mkdirSync(binDir, { recursive: true });
const stubJs = join(binDir, "claude-stub.mjs");
if (!existsSync(stubJs)) {
  writeFileSync(
    stubJs,
    [
      "const args = process.argv.slice(2);",
      "if (args.some((a) => a === '--version' || a === '-v')) { process.stdout.write('claude 0.0.0-e2e-stub\\n'); process.exit(0); }",
      "if (!args.some((a) => a === '--print' || a === '-p')) { setInterval(() => {}, 3600_000); }",
      "else {",
      "  process.stdin.resume();",
      "  process.stdin.on('data', () => {});",
      "  process.stdout.write(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }) + '\\n');",
      "  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok' }) + '\\n');",
      "  process.stdin.destroy();",
      "  process.exit(0);",
      "}",
      "",
    ].join("\n"),
  );
}
const stubCmd = join(binDir, "claude.cmd");
if (!existsSync(stubCmd)) {
  writeFileSync(stubCmd, `@echo off\r\nnode "%~dp0claude-stub.mjs" %*\r\n`);
}

// The name tag the tests' port guard reads (see start-test-server.sh); the server ignores it.
const server = spawn(program, ["--started-by=start-test-server"], {
  cwd: REPO_ROOT,
  env,
  stdio: "inherit",
});
server.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
// A test server must not outlive its run: a run cut halfway left servers alive
// for days. When whoever started this wrapper is gone, or after a fixed
// lifetime, the whole tree goes (the server spawns bridges), then this wrapper
// exits. The owner rules are the ones of start-test-server.sh.
const owner = Number(process.env.TOPICS_TEST_SERVER_OWNER_PID ?? process.ppid);
const maxAgeSec = Number(process.env.TOPICS_TEST_SERVER_MAX_AGE_SEC ?? 10800);
const born = Date.now();
const ownerGone = () => {
  if (!(owner > 1)) return false;
  try {
    process.kill(owner, 0);
    return false;
  } catch (err) {
    return err.code === "ESRCH";
  }
};
setInterval(() => {
  if (!ownerGone() && !(maxAgeSec > 0 && Date.now() - born >= maxAgeSec * 1000)) return;
  spawnSync("taskkill", ["/pid", String(server.pid), "/T", "/F"], { stdio: "ignore" });
  process.exit(0);
}, 1000);
server.on("error", (err) => {
  console.error(`[start-test-server.win] cannot start the server: ${err.message}`);
  process.exit(1);
});
