// The platform-dependent choices of the PTY bridge daemon, kept OUT of the daemon
// itself for one reason: pty-bridge.mjs starts a real daemon the moment it is
// imported, so nothing in it can be tested for a platform the test is not running
// on. These are pure functions that take the platform as an argument, so the
// Windows behaviour is checked from a Mac (see pty-bridge-platform.test.ts).
//
// Every branch here already exists in the twin bridge in Rust
// (desktop-tauri/pty-bridge: TRUE_PROG/TRUE_ARGS, transport::pid_path_for,
// build_env) and in the server (server/utils/path-env.ts). The Node bridge is
// what a checkout actually runs — including the Windows checkout — and it was
// the only one of the three still assuming unix.

import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * La sessione launchd del processo: 'Aqua' dentro la sessione grafica dell'utente.
 * Un ponte staccato sopravvive a un logout o a un crash di WindowServer, la sua
 * sessione no: ogni figlio che fa nascere da lì non legge il Portachiavi (Claude
 * Code dice «Not logged in»), non vede gli appunti e non apre il browser. Visto il
 * 07/10/2026: ponte del 22/09, sessione grafica ripartita il 06/10 alle 19:38,
 * terminali senza login per 17 ore. '' = sessione morta, null = non macOS.
 */
export function guiSessionName(
  platform = process.platform,
  run = () => execFileSync('/bin/launchctl', ['managername'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }),
) {
  if (platform !== 'darwin') return null;
  try { return String(run()).trim(); } catch { return ''; }
}

/**
 * Il ponte si rifà quando lui è fuori dalla sessione grafica e il server dentro:
 * quello nuovo nasce dal server e la eredita. Se nemmeno il server è in 'Aqua'
 * (test, ssh) rifarlo non cambia niente; un ponte vecchio che non manda la
 * sessione (undefined) non si tocca. `serverSession` si chiama solo nel caso
 * sospetto, così il pong sano non costa un processo.
 */
export function bridgeOutsideGuiSession(bridgeSession, serverSession) {
  if (typeof bridgeSession !== 'string' || bridgeSession === 'Aqua') return false;
  return serverSession() === 'Aqua';
}

/**
 * A program that starts and exits immediately, for the self-test and for the
 * single-instance health probe.
 *
 * On unix `/bin/sh -c :` is the portable choice: /bin/sh is guaranteed
 * everywhere, whereas /bin/true was dropped on macOS 26 (only /usr/bin/true is
 * left there). On Windows neither the program nor the `/tmp` working directory
 * exists, and node-pty answers a missing program with `File not found: ` and an
 * empty name: that string, in the bridge log, is the whole reason no terminal
 * could open on Windows.
 */
export function trivialSpawn(platform = process.platform, tmpDir = tmpdir()) {
  if (platform === 'win32') return { shell: 'cmd.exe', args: ['/c', 'exit'], cwd: tmpDir };
  return { shell: '/bin/sh', args: ['-c', ':'], cwd: '/tmp' };
}

/**
 * Pids of node-pty spawn-helpers that were orphaned before they could exec.
 *
 * The helper opens the pty slave and only then execs the program, so while it
 * is still named `spawn-helper` it has not become the shell yet. If the bridge
 * that owns the pty dies in that window (SIGTERM during the start-up probe, a
 * killed release smoke), the helper is left with ppid 1 and its open on the
 * slave never returns: it lives forever and pins the release folder it runs
 * from. A helper that did exec shows the program name, never `spawn-helper`,
 * so matching on the name cannot hit a live session.
 *
 * `psOutput` is `ps -axww -o pid=,ppid=,command=`. Any node-pty install matches
 * (`<releases>/<release>/node_modules/node-pty/**\/spawn-helper`, prebuilds/ or
 * build/Release/): the orphan that pins an OLD release belongs to a bridge of that
 * release, never to the one running the reaper.
 */
export function orphanSpawnHelperPids(psOutput) {
  const out = [];
  for (const line of String(psOutput).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m || m[2] !== '1') continue;
    if (/\/node_modules\/node-pty\/(?:.*\/)?spawn-helper(\s|$)/.test(m[3])) out.push(Number(m[1]));
  }
  return out;
}

/**
 * Where the pidfile of the bridge owning `socketPath` lives.
 *
 * On unix the socket is a file and the pidfile sits beside it. On Windows the
 * socket is a named pipe (`\\.\pipe\...`), which is not a filesystem path at
 * all: the `.sock` suffix is not there to swap, so the naive replace returns the
 * pipe name itself and writing the pid to it fails. The pidfile goes to TEMP,
 * carrying the pipe's name so two instances stay distinct — the same rule as
 * `transport::pid_path_for` in the Rust bridge and `bridgePidPath()` in the
 * server. If the two halves disagree, the server can never find the owner of a
 * degraded bridge to retire it.
 */
export function pidPathFor(socketPath, platform = process.platform, tmpDir = tmpdir()) {
  if (platform === 'win32') {
    const leaf = socketPath.split('\\').pop() || 'topics-pty-bridge';
    return path.join(tmpDir, `${leaf}.pid`);
  }
  return socketPath.replace(/\.sock$/, '.pid');
}

/**
 * Where the AI bridge listens. A Unix socket is a file under /tmp; Windows has
 * no such thing, and its named pipe lives in a namespace of its own, gone with
 * the process that opened it. One rule for the daemon (`ai-bridge.mjs`) and its
 * client (`lib/ai-bridge-client.ts`).
 */
export function aiBridgeSocketPath(hash, platform = process.platform) {
  return platform === 'win32' ? `\\\\.\\pipe\\topics-ai-bridge-${hash}` : `/tmp/topics-ai-bridge-${hash}.sock`;
}

/**
 * Can `fs.existsSync(socketPath)` answer "is a bridge listening?"
 *
 * Only on unix, where the socket is a file. On Windows `existsSync` of a named
 * pipe ALWAYS answers false, healthy bridge or not, so a guard built on it reads
 * "no bridge, ever" and the probe never even tries to connect. There the
 * question belongs to the connection attempt, which is the only thing that
 * knows (same reasoning as `socketMightExist()` in the server).
 */
export function socketIsFile(platform = process.platform) {
  return platform !== 'win32';
}

/**
 * The extra directories prepended to a PTY child's PATH, and the separator that
 * joins them.
 *
 * The separator is `;` on Windows, where `:` is the drive letter's own
 * punctuation: joining with `:` does not merely fail to separate, it welds
 * `C:\WINDOWS\system32` into a longer nonexistent entry, and the shell we are
 * trying to launch (`powershell.exe`) stops being findable. The directories
 * differ too: the unix list is nine paths that do not exist on Windows, and the
 * Windows list is where per-user CLI installs actually land.
 */
export function pathAugmentation(home, platform = process.platform) {
  if (platform === 'win32') {
    return {
      separator: ';',
      extra: [
        `${home}\\.local\\bin`,
        `${home}\\.bun\\bin`,
        `${home}\\.cargo\\bin`,
        `${home}\\AppData\\Roaming\\npm`,
        `${home}\\AppData\\Local\\Microsoft\\WinGet\\Links`,
      ],
    };
  }
  return {
    separator: ':',
    extra: [
      `${home}/.local/bin`,
      `${home}/.bun/bin`,
      '/opt/homebrew/bin',
      '/opt/homebrew/sbin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
    ],
  };
}

/**
 * The augmented PATH for a PTY child, and the env key to write it under.
 *
 * That key is a Windows problem: environment variables are case-insensitive
 * there and the inherited value is usually spelled `Path`, so adding a `PATH`
 * beside it leaves two entries in conflict and the child reads whichever it
 * likes. We reuse the spelling the parent used and drop any other.
 */
export function augmentedPath(env, home, platform = process.platform) {
  const { separator, extra } = pathAugmentation(home, platform);
  const spellings = platform === 'win32'
    ? Object.keys(env).filter((k) => k.toLowerCase() === 'path')
    : (env.PATH === undefined ? [] : ['PATH']);
  const key = spellings[0] ?? 'PATH';
  const current = spellings.map((k) => env[k]).find((v) => v) || '';
  const seen = new Set();
  const parts = [];
  for (const entry of [...extra, ...current.split(separator)]) {
    const trimmed = (entry || '').trim();
    if (!trimmed) continue;
    // De-duplicated case-insensitively on Windows, where paths are.
    const fingerprint = platform === 'win32' ? trimmed.toLowerCase() : trimmed;
    if (seen.has(fingerprint)) continue;
    seen.add(fingerprint);
    parts.push(trimmed);
  }
  return { key, value: parts.join(separator), drop: spellings.filter((k) => k !== key) };
}

// Pure parse/validate for one JSON-line frame read off the probe socket in
// pty-bridge.mjs probeBridge(); exported so a test can reach it without
// starting the daemon.
export function parseProbeFrame(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return null;
  }
  // A bare `null`/number/string line parses fine but is not a frame — reject
  // it here so callers never touch .id/.type on a non-object.
  if (!msg || typeof msg !== 'object') return null;
  return msg;
}
