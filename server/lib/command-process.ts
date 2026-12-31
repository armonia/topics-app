/**
 * THE PIECES OF A `run_command` PROCESS THAT DO NOT NEED THE REGISTRY.
 *
 * `run_command` runs an arbitrary command in the topic's project as a process
 * of Topics (`routes/processes.ts`, source `command`): the Processes panel
 * shows it, it outlives the CLI that asked for it, and when it ends the topic
 * that launched it is told (`lib/process-exit-wake.ts`). The registry keeps
 * the state; what lives here is the shape of the spawn and the two reads that
 * decide how a row closes.
 */
import { readFileSync, realpathSync, statSync } from "fs";
import { resolve } from "path";
import { isInsideDir } from "../../scripts/lib/bundle/path-containment";

/** Rounds of the drain made once a second before it slows down: about half a minute. */
export const DRAIN_FAST_ROUNDS = 30;
/** Seconds between two rounds of a long drain: also how late, at most about one and a half times this, a peer's end is seen. */
export const DRAIN_SLOW_SEC = 10;

/**
 * The drain: while another process of the leader's group lives, wait.
 *
 * A wait can last days (a server, a `nohup`), and each round starts processes:
 * 29 of them were 144 `sleep` in 15 s, plus `id`, `date`, `find` and `ps`. So
 * only the first `DRAIN_FAST_ROUNDS` rounds run once a second; after them a
 * round runs every `DRAIN_SLOW_SEC` (`_topics_drain_pause`).
 *
 * The scan runs `ps` in the FOREGROUND into a file of a private directory
 * (`mkdir` is atomic, so two leaders never share it), then reads it. A plain
 * external command run in the foreground inherits the drain's ignored TERM;
 * under zsh every child the shell forks for itself does not, an async job, a
 * `( )` subshell or a `$( )`, which is why none of them appears here. The scan
 * used to be `ps > fifo &` read through a FIFO, and a Stop's TERM that
 * killed that async child between its fork and the open of the FIFO's write
 * end left the leader blocked forever in the open of the read end: deaf to
 * TERM, it never wrote the exit code and lived until the SIGKILL after the
 * grace (exit code null, about one Stop in seventy on a loaded Mac).
 *
 * Every direct child of the leader at this point is the drain's own: the
 * command was reaped by the `wait` before it, and what the command left behind
 * was reparented away. So a row whose parent is the leader is the scan itself
 * and is skipped, the leader too, and anything else in the group is a peer.
 *
 * A scan killed by a signal is not an empty group. procps `ps` (Linux)
 * installs its own TERM handler over the inherited ignore, so a Stop's TERM can
 * end it mid-scan (status 143); read as "no peers", that let the leader leave
 * while a peer still ran. Such a scan is retried at the next round, up to 30 in
 * a row, so a `ps` that keeps dying cannot hold the leader forever. A plain
 * failure (status 1: nothing matched) is read as the listing it left, empty.
 *
 * The private directory's `mkdir` can fail forever too: a permanent error
 * (the parent gone, no permission, disk full, name too long) never clears no
 * matter how long the name grows. A missing parent gets a file-less private scan, never `/tmp`; any
 * other failure is capped at 20 tries, after which the scan returns 2 like a
 * killed `ps`, so the drain's own retry limit still ends the leader.
 */
function waitForGroupMembersScript(platform: NodeJS.Platform): string {
  void platform;
  return [
    // One process table snapshot per machine and user, shared by every wrapper that drains at once: N waiting commands cost one `ps` per refresh window, not N per second (every `ps` is a getpwuid round trip to the directory daemon on macOS). The first line is the epoch second it was taken.
    "_topics_group_has_peers() {",
    '  _topics_scan_parent="${TMPDIR:-/tmp}"',
    // A TMPDIR that is set but gone (a test cleanup removing its own temp dir under a live drain) gets a private, file-less scan: falling back to the machine's /tmp would leave a snapshot outside the caller's temp dir that no drain of that caller ever cleans up.
    '  if [ ! -d "$_topics_scan_parent" ]; then',
    '    _topics_rows=$(ps -A -o pid=,ppid=,pgid= 2>/dev/null) || return 2',
    "    _topics_found=0",
    "    set -f; set -- $_topics_rows; set +f",
    '    while [ "$#" -ge 3 ]; do',
    '      if [ "$3" = "$$" ] && [ "$1" != "$$" ] && [ "$2" != "$$" ]; then _topics_found=1; fi',
    "      shift 3",
    "    done",
    '    [ "$_topics_found" -eq 1 ]',
    "    return",
    "  fi",
    '  [ -n "$_topics_uid" ] || _topics_uid=$(id -u)',
    '  _topics_snap="$_topics_scan_parent/topics-ps-snapshot-$_topics_uid"',
    "  _topics_now=$(date +%s)",
    // A helper killed by a Stop's TERM leaves its substitution empty: that is a failed scan, never an empty group.
    '  case "$_topics_now$_topics_uid" in ""|*[!0-9]*) return 2 ;; esac',
    "  _topics_ts=0",
    '  { IFS= read -r _topics_ts; } 2>/dev/null < "$_topics_snap"',
    '  case "$_topics_ts" in ""|*[!0-9]*) _topics_ts=0 ;; esac',
    // Reuse a snapshot that is newer than this drain's marker (its mtime is stamped from BEFORE its `ps` ran, so it cannot predate a peer the command left) and younger than the window; otherwise refresh it under a lock. A lock whose snapshot is over 10 s old belongs to a killed refresher and is ignored.
    '  _topics_fresh=1',
    '  if [ -n "$_topics_marker" ]; then [ "$_topics_snap" -nt "$_topics_marker" ] || _topics_fresh=0; fi',
    '  if [ "$_topics_fresh" -eq 0 ] || [ $((_topics_now - _topics_ts)) -ge "${_topics_window:-1}" ]; then',
    '    _topics_lock="$_topics_snap.lock"',
    // The lock holds its refresher's pid. A refresher killed mid-scan (a Stop, a SIGKILL of its group) leaves the lock behind: a pid that no longer answers `kill -0` (a builtin, no `ps`) or a pid file still empty after three ticks marks it stale, and it is taken over at once instead of stalling every drain on the machine.
    '    _topics_got_lock=0',
    '    if mkdir "$_topics_lock" 2>/dev/null; then _topics_got_lock=1; else',
    '      _topics_holder=""',
    '      { IFS= read -r _topics_holder; } 2>/dev/null < "$_topics_lock/pid"',
    '      case "$_topics_holder" in ""|*[!0-9]*) _topics_holder=""; _topics_lock_blank=$((${_topics_lock_blank:-0} + 1)) ;; *) _topics_lock_blank=0 ;; esac',
    '      if { [ -n "$_topics_holder" ] && ! kill -0 "$_topics_holder" 2>/dev/null; } || [ "${_topics_lock_blank:-0}" -ge 3 ]; then',
    '        rm -rf "$_topics_lock" 2>/dev/null; _topics_lock_blank=0',
    '        mkdir "$_topics_lock" 2>/dev/null && _topics_got_lock=1',
    '      fi',
    '    fi',
    '    if [ "$_topics_got_lock" -eq 1 ]; then',
    '      printf "%s\\n" "$$" > "$_topics_lock/pid" 2>/dev/null',
    '      : > "$_topics_snap.$$.s"',
    '      if ps -A -o pid=,ppid=,pgid= > "$_topics_snap.$$" 2>/dev/null; then',
    '        { printf "%s\n" "$_topics_now"; cat "$_topics_snap.$$"; } > "$_topics_snap.$$.n" && touch -r "$_topics_snap.$$.s" "$_topics_snap.$$.n" && mv -f "$_topics_snap.$$.n" "$_topics_snap"',
    "        _topics_scan_rc=$?",
    "      else _topics_scan_rc=2; fi",
    '      rm -f "$_topics_snap.$$" "$_topics_snap.$$.n" "$_topics_snap.$$.s"',
    '      rm -f "$_topics_lock/pid"; rmdir "$_topics_lock" 2>/dev/null',
    '      [ "$_topics_scan_rc" -eq 0 ] || return 2',
    "    else",
    // Somebody else is refreshing: give them a moment. If what they wrote still cannot be trusted for this drain, assume peers and look again next tick.
    "      sleep 0.3",
    '      [ -r "$_topics_snap" ] || return 2',
    '      if [ -n "$_topics_marker" ] && ! [ "$_topics_snap" -nt "$_topics_marker" ]; then return 0; fi',
    "    fi",
    "  fi",
    // The directory can vanish under a drain; that is a failed scan, not an empty group.
    '  [ -r "$_topics_snap" ] || return 2',
    "  _topics_found=0",
    "  _topics_first=1",
    '  while IFS=" " read -r _topics_pid _topics_ppid _topics_pgid; do',
    '    if [ "$_topics_first" -eq 1 ]; then _topics_first=0; continue; fi',
    '    if [ "$_topics_pgid" = "$$" ] && [ "$_topics_pid" != "$$" ] && [ "$_topics_ppid" != "$$" ]; then _topics_found=1; fi',
    '  done 2>/dev/null < "$_topics_snap"',
    '  [ "$_topics_found" -eq 1 ]',
    // The scan never writes into the command's output: a missing snapshot or a failing helper is a return code, not a message.
    "} 2>/dev/null",
    // When the last waiting wrapper leaves, the shared snapshot goes with it, so nothing is left behind in a temp directory the caller does not own.
    "_topics_drain_cleanup() {",
    '  rm -f "$_topics_marker"',
    '  [ -n "$_topics_marker_dir" ] || return 0',
    '  [ -z "$(find "$_topics_marker_dir" -maxdepth 1 -name "topics-ps-marker-*" 2>/dev/null)" ] && rm -f "$_topics_marker_dir/topics-ps-snapshot-${_topics_uid:-$(id -u)}"',
    "  return 0",
    "}",
    // The pause between two rounds. A Stop must not be slept through: the leader has to write the exit code before the SIGKILL that follows the grace. A long pause is therefore a `sleep` waited on with TERM trapped, which the Stop's TERM interrupts, and it is only taken while the stop file (written before that TERM, read with a builtin) is absent. Either one brings the once-a-second rounds back. The trap lasts as long as the `wait` and no more (DRAIN_IGNORES_TERM). The `sleep` is ours, so SIGKILL ends it: a TERM to a child that has not exec'd yet is discarded.
    "_topics_drain_is_slow() {",
    '  [ "$_topics_round" -ge "$_topics_fast_rounds" ] && ! { [ -n "$_topics_stop" ] && [ -e "$_topics_stop" ]; }',
    "}",
    "_topics_drain_pause() {",
    "  if ! _topics_drain_is_slow; then",
    "    _topics_round=$((_topics_round + 1)); sleep 1; return 0",
    "  fi",
    "  _topics_woken=0",
    "  trap '_topics_woken=1; _topics_round=0' TERM",
    `  sleep ${DRAIN_SLOW_SEC} </dev/null >/dev/null 2>&1 &`,
    '  if [ -n "$_topics_stop" ] && [ -e "$_topics_stop" ]; then _topics_woken=1; else wait "$!"; fi',
    '  trap "" TERM',
    '  [ "$_topics_woken" -eq 0 ] || { kill -KILL "$!"; wait "$!"; }',
    "} 2>/dev/null",
    "_topics_wait_for_group_members() {",
    "  _topics_scan_failures=0",
    // No marker outside the caller's temp dir: with TMPDIR gone the scan runs without files and needs none.
    '  _topics_marker_dir="${TMPDIR:-/tmp}"; [ -d "$_topics_marker_dir" ] || _topics_marker_dir=""',
    '  _topics_marker=""',
    '  if [ -n "$_topics_marker_dir" ]; then _topics_marker="$_topics_marker_dir/topics-ps-marker-$$"; { : > "$_topics_marker"; } 2>/dev/null || _topics_marker=""; fi',
    "  _topics_round=0",
    `  _topics_fast_rounds=${DRAIN_FAST_ROUNDS}`,
    "  while :; do",
    // The age a shared snapshot may reach. One second while the rounds are fast, so a peer that ends is seen at once; half a slow pause afterwards, so the waiting wrappers go on sharing one `ps`.
    `    _topics_window=1; if _topics_drain_is_slow; then _topics_window=${DRAIN_SLOW_SEC / 2}; fi`,
    "    _topics_group_has_peers",
    '    case "$?" in',
    "      0) _topics_scan_failures=0 ;;",
    '      1) _topics_drain_cleanup; return 0 ;;',
    '      *) _topics_scan_failures=$((_topics_scan_failures + 1)); [ "$_topics_scan_failures" -lt 30 ] || { _topics_drain_cleanup; return 0; } ;;',
    "    esac",
    "    _topics_drain_pause",
    "  done",
    "}",
  ].join("\n");
}

/**
 * Does the group hold a TCP port in LISTEN state? The watchdog asks at the
 * deadline, not at the start: a command is a service when it ends up serving,
 * whatever it looked like when it began. `lsof -a -g` where it exists (macOS,
 * most Linux), else `ss` matched against the group's pids. The check lives in
 * the wrapper so a stopped or restarted server changes nothing.
 */
function groupListensScript(platform: NodeJS.Platform): string {
  const groupSelector = platform === "linux" ? '"-$$"' : '-g "$$"';
  return [
    "_topics_group_listens() {",
    '  if command -v lsof >/dev/null 2>&1; then _topics_l=$(lsof -a -g "$$" -iTCP -sTCP:LISTEN -t 2>/dev/null); [ -n "$_topics_l" ]; return "$?"; fi',
    '  command -v ss >/dev/null 2>&1 || return 1',
    '  _topics_l=$(ss -ltnHp 2>/dev/null)',
    `  for _topics_p in $(ps -o pid=,pgid= ${groupSelector} 2>/dev/null | while read -r _topics_a _topics_b; do [ "$_topics_b" = "$$" ] && printf '%s\n' "$_topics_a"; done); do`,
    '    case "$_topics_l" in *"pid=$_topics_p,"*) return 0 ;; esac',
    "  done",
    "  return 1",
    "}",
  ].join("\n");
}

/**
 * The command starts from a guard /bin/sh that, after its own exec, looks for
 * the stop file the registry writes before it sends SIGTERM to the group.
 *
 * The leader traps TERM (`trap ':'`) to stay alive and write the exit code. A
 * TERM that lands between that trap and the child's exec hits the handler the
 * fork inherited and is lost: the command started anyway and lived until the
 * SIGKILL after the grace. After the exec TERM is back to its default, so
 * either the TERM arrives here and kills the guard, or it came earlier and the
 * file is already there. 143 is what a shell reports for a child killed by
 * TERM. The guard is always /bin/sh: zsh would read `.zshenv` once more.
 */
const START_UNLESS_STOPPING = `/bin/sh -c 'if [ -e "$1" ]; then exit 143; fi; shift; exec "$@"' _`;

/**
 * The first step of both EXIT traps, before the drain: from here on the leader
 * ignores TERM instead of trapping it.
 *
 * A trapped TERM interrupts whatever the drain is blocked in, and each place
 * ended the leader too early: when the scan still read a FIFO, dash exited on
 * the interrupted open before the exit code was written and zsh went on without
 * a scan; an interrupted scan stops the drain and the leader leaves while a peer
 * that outlives TERM still runs, and the delayed SIGKILL, which checks the
 * leader first, no longer fires.
 *
 * Ignoring is right only here. The command has already ended, and what the
 * drain starts (mkdir, ps, rm, rmdir, sleep 1) runs in the foreground,
 * inherits the ignore and lasts a second at most. The one exception is the
 * long pause, which traps TERM to be woken by a Stop (`_topics_drain_pause`).
 * Earlier the ignore would pass through exec and leave the command deaf to
 * Stop, which is why the leader starts with `trap ':'`.
 */
const DRAIN_IGNORES_TERM = `trap "" TERM`;

/**
 * Is there a POSIX shell to run a command in? Not on Windows. The one answer
 * the three places that depend on it read: the spawn below, the bridge that
 * offers `run_command` (`toolsForProfile`) and the system prompt that sends
 * the agent to it (`topicsAgentSystemPrompt`).
 */
export function hasCommandShell(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== "win32";
}

/**
 * The supervisor shell keeps the group identity alive while a child shell
 * runs the command. Its EXIT trap preserves the status, drains group peers,
 * and writes the code beside the log, the only witness after a server reload.
 *
 * zsh on macOS, where it is the shell the agent's own Bash tool runs, so a
 * command behaves as it would there. `/bin/sh` on the other POSIX systems the
 * sidecar ships for: zsh is not installed by default on Linux. Null on
 * Windows, which has no POSIX shell to wrap the command in: `run_command` is
 * not offered there (`toolsForProfile`).
 */
export function commandArgv(command: string, exitPath: string, stopPath: string, platform: NodeJS.Platform = process.platform, cap?: { markPath: string; seconds: number }): string[] | null {
  if (!hasCommandShell(platform)) return null;
  const shell = platform === "darwin" ? "/bin/zsh" : "/bin/sh";
  const seconds = cap && cap.seconds > 0 ? Math.max(1, Math.floor(cap.seconds)) : 0;
  // The cap, like a job's: a watchdog the wrapper owns. At the deadline a
  // group that listens on a TCP port is a service and is left alone; anything
  // else gets the mark file and TERM, and the leader writes the code as usual.
  // The EXIT trap kills the watchdog first, or its `sleep` would be a peer the
  // drain waits for.
  const watchdog = seconds
    ? [
      groupListensScript(platform),
      // One second per sleep, never the whole limit: a TERM that lands while the watchdog forks its `sleep` can still leave that `sleep` behind (the handler cannot always see its pid), and a limit-long orphan holds the leader's drain, and the exit code of a command that ended at once, for the whole limit. A one-second orphan is gone by the drain's next scan.
      `( trap '${WATCHDOG_TERM_HANDLER}' TERM; _topics_deadline=$(( $(date +%s) + $6 )); while [ "$(date +%s)" -lt "$_topics_deadline" ]; do sleep 1 & wait "$!"; done; _topics_group_listens || { printf 1 > "$5"; kill -TERM "-$$"; } ) &`,
      "_topics_watchdog=$!",
    ].join("\n")
    : "_topics_watchdog=";
  // The watchdog is forked BEFORE the leader traps TERM (WATCHDOG BEFORE THE TERM TRAP, below).
  const script = `${waitForGroupMembersScript(platform)}\n_topics_stop=$4\n${watchdog}\ntrap ':' TERM\ntrap 'rc=$?; trap - EXIT; [ -z "$_topics_watchdog" ] || kill "$_topics_watchdog" 2>/dev/null; ${DRAIN_IGNORES_TERM}; wait; _topics_wait_for_group_members; printf "%s\\n" "$rc" > "$3"; exit "$rc"' EXIT; ${START_UNLESS_STOPPING} "$4" "$1" -c "$2"; exit "$?"`;
  return [shell, "-c", script, "_", shell, command, exitPath, stopPath, ...(seconds && cap ? [cap.markPath, String(seconds)] : [])];
}

/**
 * What the watchdog subshell does on TERM: kill its `sleep` and leave.
 *
 * It reads `$!`, not the variable the subshell assigns from it. A TERM that
 * lands after the `sleep` forked and before `_topics_sleep=$!` runs the trap
 * with the variable still empty: `kill ""` kills nothing, the `sleep` outlives
 * the subshell inside the group, and the leader's drain waits for it until the
 * time limit, so the exit code of a command that ended in milliseconds is never
 * written (64 of 300 wrappers on a loaded Linux machine). `$!` is set by the
 * fork itself, so there is no window.
 *
 * A second window remains, and it is the one that made this test flaky twice:
 * a `sleep` that has forked but not yet exec'd still runs the shell's own code
 * with the subshell's TERM handler inherited (dash), so a TERM sent to it is
 * only recorded and then discarded by the `exec`, and a single `kill "$!"` can
 * hit the right pid and kill nothing. The handler therefore repeats the TERM
 * until `kill -0` finds the `sleep` gone (after `jobs` has reaped it), for at most 3 seconds so a recycled pid cannot hold it forever.
 */
/** Seconds between two reads of the wall clock by the watchdog: the most a sleeping machine can overshoot the deadline once it wakes. */
export const WATCHDOG_TICK_SEC = 5;

/*
 * WATCHDOG BEFORE THE TERM TRAP. Why both wrappers fork the watchdog before `trap ':' TERM`: a subshell forked
 * after it inherits the leader's handler until it installs its own, and dash
 * (Linux's /bin/sh) drops a TERM caught in that window instead of acting on
 * it. A command that ends at once makes the leader send that TERM while the
 * watchdog may not have run yet on a loaded machine: the watchdog lived on
 * for the whole limit, the leader's `wait` with it, and the exit code was
 * never written (CI 148618421874; 15 of 15 TERMs lost in dash in a probe
 * that kills right after the fork, 0 of 15 with this order, zsh 0 either way).
 * Forked first, the watchdog starts with TERM at its default: one that lands
 * before its own trap simply ends it.
 */

/**
 * Repeats the TERM until the sleep is gone: a just-forked dash child still runs shell code with the inherited
 * handler and discards a TERM that lands before its `exec`. No external command is used to look (`ps` can be
 * missing or hang): `kill -0` after `jobs`, which reaps a dead child so it no longer counts as alive. The TERM
 * goes first, and the whole loop is capped at 3 seconds of wall clock, against a hung host, a recycled pid or a
 * sleep that ignores TERM.
 */
export const WATCHDOG_TERM_HANDLER = '_topics_end=$(( $(date +%s) + 3 )); while :; do kill "$!" 2>/dev/null || break; jobs >/dev/null 2>&1; kill -0 "$!" 2>/dev/null || break; [ "$(date +%s)" -ge "$_topics_end" ] && break; done; exit 0';

/**
 * The wrapper of a scheduled command (CMDRUN-07): argv instead of a shell line,
 * the exit code written beside the log, and a time limit the wrapper enforces
 * itself, so it holds with the server stopped. At the limit it marks the
 * timeout file and sends TERM to its own group; the command ends and the
 * leader writes the code as for any other end. Positional parameters: exit
 * file, stop file, timeout mark, seconds, then the argv.
 */
export function jobArgv(argv: string[], exitPath: string, stopPath: string, timeoutPath: string, timeoutSec: number, platform: NodeJS.Platform = process.platform): string[] | null {
  if (!hasCommandShell(platform) || !argv.length) return null;
  const shell = platform === "darwin" ? "/bin/zsh" : "/bin/sh";
  const script = [
    waitForGroupMembersScript(platform),
    "_topics_exit=$1; _topics_stop=$2; _topics_mark=$3; _topics_limit=$4; shift 4",
    // The deadline is an instant read from the wall clock, checked every few seconds: a single long `sleep N` stops counting while the machine sleeps.
    `( trap '${WATCHDOG_TERM_HANDLER}' TERM; _topics_deadline=$(( $(date +%s) + _topics_limit )); while :; do _topics_left=$(( _topics_deadline - $(date +%s) )); [ "$_topics_left" -le 0 ] && break; [ "$_topics_left" -gt ${WATCHDOG_TICK_SEC} ] && _topics_left=${WATCHDOG_TICK_SEC}; sleep "$_topics_left" & wait "$!"; done; printf 1 > "$_topics_mark"; kill -TERM "-$$" ) &`,
    "_topics_watchdog=$!",
    // After the watchdog, never before it (WATCHDOG BEFORE THE TERM TRAP, above).
    "trap ':' TERM",
    `trap 'rc=$?; trap - EXIT; kill "$_topics_watchdog" 2>/dev/null; ${DRAIN_IGNORES_TERM}; wait; _topics_wait_for_group_members; printf "%s\\n" "$rc" > "$_topics_exit"; exit "$rc"' EXIT`,
    `${START_UNLESS_STOPPING} "$_topics_stop" "$@"; exit "$?"`,
  ].join("\n");
  return [shell, "-c", script, "_", exitPath, stopPath, timeoutPath, String(Math.max(1, Math.floor(timeoutSec))), ...argv];
}

/** Keep the registered group leader alive through TERM while its child command exits. */
export function commandGroupArgv(argv: string[], stopPath: string, platform: NodeJS.Platform = process.platform): string[] {
  if (platform === "win32") return argv;
  const shell = platform === "darwin" ? "/bin/zsh" : "/bin/sh";
  return [shell, "-c", `${waitForGroupMembersScript(platform)}\n_topics_stop=$1; shift; trap ':' TERM; trap 'trap - EXIT; ${DRAIN_IGNORES_TERM}; wait; _topics_wait_for_group_members' EXIT; ${START_UNLESS_STOPPING} "$_topics_stop" "$@"`, "_", stopPath, ...argv];
}

/**
 * The exit code the wrapper wrote, or null when there is none: the process
 * was killed before it could write (a Stop, a SIGKILL), or it never ran.
 * Null is read as «unknown», never as success.
 */
export function readExitCode(exitPath: string): number | null {
  try {
    const raw = readFileSync(exitPath, "utf8").trim();
    return /^-?\d+$/.test(raw) ? Number(raw) : null;
  } catch {
    return null;
  }
}

/**
 * When a command found dead at boot ended. It ended while the server was down,
 * and the boot is not when: the exit file is written as it exits, and without
 * one (the machine went down with it) its log was last written when it last
 * lived. Never before its start, which is what is left when neither is there.
 */
export function endedWhileAway(exitPath: string, logPath: string, startedAt: string): string {
  const mtimeOf = (path: string) => { try { return statSync(path).mtimeMs; } catch { return null; } };
  const at = mtimeOf(exitPath) ?? mtimeOf(logPath);
  const start = Date.parse(startedAt);
  return new Date(at !== null && at > start ? at : start).toISOString();
}

/**
 * Where the command runs: `cwd` resolved against the project root (relative,
 * or absolute but inside it), symlinks resolved on both sides, and it has to
 * be an existing directory. Null otherwise, and the route answers 400 without
 * spawning anything: `../..` and an absolute path elsewhere are the two ways
 * out, and a symlink inside the project pointing outside is the third.
 */
export function confineCommandCwd(root: string, cwd: unknown): string | null {
  if (cwd !== undefined && cwd !== null && typeof cwd !== "string") return null;
  try {
    const realRoot = realpathSync(root);
    const target = realpathSync(resolve(realRoot, typeof cwd === "string" && cwd.trim() ? cwd.trim() : "."));
    if (!isInsideDir(target, realRoot)) return null;
    return statSync(target).isDirectory() ? target : null;
  } catch {
    return null;
  }
}
