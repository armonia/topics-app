/**
 * EVERY SYNCHRONOUS SPAWN LEFT IN THE SERVER, WITH ITS REASON.
 *
 * A `spawnSync` / `execSync` / `execFileSync` stops the single event loop for
 * as long as the child lives: streams, WebSockets and every other request wait
 * with it. T5 gave each one a deadline (`spawn-deadline-scan.test.ts`); this
 * scan says WHERE they may still be, so that none comes back on a periodic or
 * per-request path. Each entry names the call and why it is not on such a path.
 * A new call, or an entry whose call is gone, turns it red.
 *
 * Lines that are comments (`//`, `*`, `/*`) are skipped: several files explain
 * in prose the `spawnSync` they no longer run.
 *
 * @covers LOOP-SPAWN-01
 */
import { describe, expect, test } from "bun:test";
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const SERVER = join(ROOT, "server");

const SYNC_CALL = /(?<![\w])(Bun\.spawnSync|spawnSync|execSync|execFileSync)\(/;

const ALLOWED: Array<{ file: string; snippet: string; why: string }> = [
  { file: "server/lib/available-memory.ts", snippet: "Bun.spawnSync([\"vm_stat\"]", why: "the node's free-RAM reading on macOS for the synchronous callers of `readAvailableMemoryMb`: one short local read, 2 s timeout. The /api/version route asks `readAvailableMemoryMbOffLoop`" },
  { file: "scripts/mail-adapters/lib/delivery-adapter.ts", snippet: "Bun.spawnSync([\"taskkill\"", why: "Windows only: the tree kill of a timed-out delivery adapter, a short local call that runs once, after the time limit" },
  { file: "scripts/lib/auth/secret-store.ts", snippet: "Bun.spawnSync([cmd, ...args]", why: "the secret store's `security` calls (Keychain backend): a short local read or write, 15 s timeout, never on a timer or in a request path" },
  { file: "server/providers/free-router/keychain-import.ts", snippet: "Bun.spawnSync([\"security\", \"find-generic-password\"", why: "the one-off import of the free-router keys from the macOS Keychain, run by an explicit user action, short local read, never on a timer or in a request path" },
  { file: "server/lib/live-checkout-branch-guard.ts", snippet: "spawnSync(\"git\"", why: "the live checkout branch guard: a short local git read that must answer before the agent's command is allowed to run" },
  { file: "server/routes/processes-persist.ts", snippet: `Bun.spawnSync(["ps", "-o", "lstart="`, why: "pidStartTime: the identity stamp of a re-adopted row at boot, and of a row at its launch, which must be on disk before the launch answers (a server that exits right after a launch must still re-adopt it: CMDRUN-03). Never on a timer." },
  { file: "server/lib/command-process-groups.ts", snippet: `Bun.spawnSync(["ps", "-o", "stat="`, why: "leaderIsZombie: only when a launch cannot read the group of a leader that is still listed, the rare case of a command that ended before its launch answered; one short local ps, 2 s timeout. Never on a timer" },
  { file: "server/lib/primary-replica.ts", snippet: "spawnSync(shell[0]!", why: "the replica stop and start commands around the DB swap of a primary change, at boot before the server listens, 60 s timeout; empty by default, so most installations never run it" },
  { file: "server/lib/primary-replica.ts", snippet: "spawnSync(\"lsof\"", why: "who holds the live DB open, asked by a primary switch at the commit and at the boot restore (before the server listens), 10 s timeout; never on a timer" },
  { file: "scripts/lib/server-program-signature.ts", snippet: "spawnSync(command, args", why: "signing the Rust program a release downloads: the release tools and the supervisor, before a server starts" },
  { file: "scripts/lib/path-env.ts", snippet: "execFileSync(shell", why: "the login shell's PATH, read once at boot" },
  { file: "server/lib/nome-installazione.ts", snippet: "execFileSync(\"/usr/sbin/scutil\"", why: "the computer name, memoized after the first read" },
  { file: "server/lib/lifecycle-losses.ts", snippet: "spawnSync(\"git\", [\"-C\", dir", why: "the loss counter's photo of a folder's uncommitted work (snapshotUncommitted, lostUncommitted): called only by the lifecycle proofs, never by the running server; 120 s timeout" },
  { file: "server/services/discord-ipc.ts", snippet: "execFileSync(\"/usr/bin/getconf\"", why: "the per-user temp dir, macOS only, remembered after the first good read (the presence asks on every connect attempt, every 30 s while Discord is closed)" },
  { file: "server/services/browser-orphan-reap.ts", snippet: "Bun.spawnSync([\"ps\"", why: "the orphan browser sweep, at boot only (reapOrphanBrowsersAtBoot)" },
  { file: "server/browser-chromium-sidecar.ts", snippet: "execFileSync(\"ps\"", why: "the profile's stale browsers, once per sidecar launch" },
  { file: "server/browser-chromium-sidecar.ts", snippet: "execFileSync(LSOF", why: "who owns the CDP port, once per sidecar launch" },
  { file: "scripts/lib/state/port-squatter.ts", snippet: "spawnSync(\"/usr/sbin/lsof\"", why: "who holds the server's own port, at boot when it is taken" },
  { file: "server/webrtc-bridge.ts", snippet: "spawnSync(\"pkill\"", why: "the orphan bridge reaped before its replacement is spawned, once per bridge start (must finish first, see the comment there)" },
  { file: "server/services/worktree-idle-sweep.ts", snippet: "spawnSync(\"git\", [\"--no-optional-locks\", \"-C\", cwd", why: "the idle sweep of worktrees (scripts/worktree-orphans.ts under launchd) never by the server: the session-end reap uses the async variants; short local git reads, 30 s timeout each" },
  { file: "server/services/worktree-idle-sweep.ts", snippet: "spawnSync(\"lsof\", [\"-w\", \"-Fn\"]", why: "who has files open under a worktree, read once per round of the nightly idle sweep (scripts/worktree-orphans.ts under launchd), never by the server; 120 s timeout" },
  { file: "server/services/dispatch-capacity.ts", snippet: "spawnSync(VM_STAT_BIN", why: "macOS only, and only when the async 10 s sample of mem-signal.ts is missing (first beat, a failed probe)" },
  { file: "server/lib/native-parity.ts", snippet: "spawnSync(\"git\", [\"-C\", cwd, \"rev-parse\"", why: "the git common dir of a turn's folder (claudeMemoryDir), 1 s timeout, only for a folder never seen: the first assembly in it. Past GIT_ROOT_TTL_MS the turn reads the memo and git is asked asynchronously behind it (T16); context/assemble.ts is synchronous" },
  { file: "runtime/bridges/pty-bridge.mjs", snippet: "execFileSync('ps', ['-axww'", why: "the orphan spawn-helper reaper, once at bridge boot, in the bridge process and not the server's loop, 3 s timeout" },
  { file: "runtime/bridges/pty-bridge-platform.mjs", snippet: "execFileSync('/bin/launchctl', ['managername']", why: "the launchd session of a bridge (guiSessionName), in the PTY and AI bridge processes, not the server's loop: once per pong, 2 s timeout" },
  { file: "server/providers/claude-cloud/keychain-boot-probe.ts", snippet: "Bun.spawnSync([\"security\", \"find-generic-password\"", why: "cloudCredentialsPresent / cloudCredentialsProbe: whether the «Cloud Claude» machine exists, BOOT ONLY (providers/index.ts and the gate's first read in dispatch-prep.ts), 5 s timeout. The heartbeat re-read is asynchronous with a deadline (keychain-status.ts, cloudCredentialsProbeAsync). The token itself is read asynchronously (creds.ts)" },
  { file: "server/providers/claude-cloud/creds.ts", snippet: "execFileSync(\"security\", [\"find-generic-password\", \"-s\", dirKeychainService(dir)", why: "readDirLogin (#2540): the Keychain login of a dedicated folder, only on macOS and only when the folder has no .credentials.json, 10 s timeout" },
  { file: "server/lib/live-checkout-branch-guard.ts", snippet: "spawnSync(\"git\"", why: "source text of the PreToolUse hook: it runs in the agent's own short-lived `bun -e`, never in the server" },
  { file: "server/services/external-proxy-ca.ts", snippet: "execFileSync(findOpenssl()", why: "building the local CA and the api.anthropic.com leaf for the external-sessions proxy: at boot, only when the files are missing or near expiry (a few openssl runs of milliseconds, once), 15 s timeout. Never on a request path" },
  { file: "server/lib/live-checkout-branch-guard.ts", snippet: "spawnSync(\"git\", [\"-C\", import.meta.dir", why: "PRODUCTION_CHECKOUT_ROOT: the toplevel of the server's own checkout, read once at module load" },
  { file: "server/lib/live-checkout-branch-guard.ts", snippet: "spawnSync(\"git\", [\"-C\", dir, ...args], { encoding: \"utf-8\", timeout", why: "the live checkout guard of a native `bash`: only when the command moves HEAD, one short local git read (5 s timeout) before it may run" },
  { file: "scripts/lib/auth/auth.ts", snippet: "spawnSync(cmd, args", why: "the Keychain, macOS only, for the write of a renewal, and for `hasCredentialsAtBoot` (provider registry, before the server listens). The `connected` getter (`hasCredentials`) answers from memory refreshed asynchronously; the plan in the snapshot is read off the loop. The turn's path (getAccessToken, recoverAfter401) asks it asynchronously (T16)" },
  { file: "server/services/review-checks.ts", snippet: "Bun.spawnSync([\"git\", \"diff\", \"--name-only\"", why: "isMacOnlyDiff: a short local git diff read once per exhausted delivery, to decide the swap fallback, 5 s timeout. Never on a timer or a per-request path" },
  { file: "server/services/visual-proof.ts", snippet: "execFileSync(\"git\", [\"log\", \"--first-parent\"", why: "D20 visual proof: which files the card's own commits touched, once per delivery capture, 5 s timeout. Never on a timer or a per-request path" },
  { file: "server/services/visual-proof.ts", snippet: "execFileSync(\"git\", [\"log\", \"-1\"", why: "D20 visual proof: the last commit that wrote this card's proof directory, to decide the cost-skip, once per delivery capture, 5 s timeout" },
  { file: "scripts/lib/git/integration-branch.ts", snippet: "Bun.spawnSync([\"git\", ...args]", why: "integrationBranchSync and landedRefSync: short local git config and ref reads, 5 s timeout, for the synchronous land target resolver, once per approve or delivery check. Never on a timer" },
  { file: "server/services/visual-proof.ts", snippet: "execFileSync(\"git\", [\"diff\", \"--name-only\", fromCommit", why: "D20 visual proof: whether the proven files changed since that commit, once per delivery capture, 5 s timeout" },
  { file: "server/lib/leased-push.ts", snippet: "spawnSync(\"git\", [\"-C\", cwd, ...args]", why: "the permission reviewer, only for a line with a leased push: up to six short local git config and ref reads, 5 s timeout, that must answer before the push may leave the fixed refusal" },
];

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "migrations") continue;
    const p = join(dir, name);
    if (lstatSync(p).isSymbolicLink()) continue;
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|mjs)$/.test(name) && !/\.(test|fixture|harness)\.ts$/.test(name)) out.push(p);
  }
}

/** `file:line  text` of every synchronous spawn call that is not on a comment line. */
function syncSpawnCalls(rel: string, source: string): Array<{ where: string; text: string }> {
  const found: Array<{ where: string; text: string }> = [];
  source.split("\n").forEach((line, i) => {
    const t = line.trim();
    if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return;
    if (SYNC_CALL.test(line)) found.push({ where: `${rel}:${i + 1}`, text: t });
  });
  return found;
}

describe("synchronous spawns in the server", () => {
  const files: string[] = [];
  walk(SERVER, files);
  walk(join(ROOT, "runtime"), files);
  // Moved out of server/, still run by it.
  walk(join(ROOT, "scripts", "lib"), files);
  walk(join(ROOT, "scripts", "mail-adapters", "lib"), files);
  const calls = files.flatMap((f) => syncSpawnCalls(relative(ROOT, f), readFileSync(f, "utf8")));

  test("each one is listed with its reason", () => {
    const unlisted = calls.filter((c) => !ALLOWED.some((a) => c.where.startsWith(`${a.file}:`) && c.text.includes(a.snippet)));
    expect(unlisted.map((c) => `${c.where}  ${c.text}`)).toEqual([]);
  });

  test("no entry outlives its call", () => {
    const stale = ALLOWED.filter((a) => !calls.some((c) => c.where.startsWith(`${a.file}:`) && c.text.includes(a.snippet)));
    expect(stale.map((a) => `${a.file}  ${a.snippet}`)).toEqual([]);
  });

  test("the scan sees a call, and not a comment about one", () => {
    expect(syncSpawnCalls("x.ts", "const r = Bun.spawnSync([\"ps\"]);")).toHaveLength(1);
    expect(syncSpawnCalls("x.ts", "  out = execFileSync(\"git\", []);")).toHaveLength(1);
    expect(syncSpawnCalls("x.ts", "// the old spawnSync( froze the loop\n * execSync( was here")).toHaveLength(0);
    expect(syncSpawnCalls("x.ts", "import { spawnSync } from \"child_process\";")).toHaveLength(0);
  });
});
