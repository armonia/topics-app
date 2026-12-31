/**
 * Runtime brake on signals sent by the native `bash` tool.
 *
 * Why: on 11/12 an agent ran `P=$(lsof -tnP -iTCP:8766 -sTCP:LISTEN -a
 * -i@127.0.0.1); kill $P`. lsof ORs the two `-i`, so `$P` held every listener
 * on 127.0.0.1 and 68 unrelated processes (the Topics server included) got a
 * SIGTERM. A textual check cannot see that: the pids only exist once `$(...)`
 * has run. So the check happens where the pids are known, at the moment of
 * the signal:
 *
 *   - `kill` is a bash builtin, so a sourced preamble shadows it with a
 *     function (exported, so `bash -c` children get it too);
 *   - `/bin/kill` via `xargs`, `pkill`, `killall` are found through PATH, so a
 *     directory of wrappers goes first in PATH (after the login profile, which
 *     on macOS rewrites PATH with path_helper).
 *
 * A target is the agent's own when it descends from the tool's shell or from the
 * process that sends the signal (a detached script stopping its own child), or when
 * its cwd is inside the workspace (a dev server started by an earlier call is
 * no longer a descendant). The cwd rule is off when the workspace is `/` or
 * HOME, and it vouches for at most MAX_BY_CWD pids per call. It is also its own
 * when an earlier command of the same chat (or of a sub-agent of it) started it:
 * those arrive as `pid:start` pairs (`server/lib/chat-processes.ts`), so a reused
 * pid never matches. Anything else is refused before any signal leaves: the
 * whole call fails, nobody is hit.
 *
 * ONE MORE TARGET, FOR TERM ONLY: the orphan a Topics test left behind (on
 * 23/12 nine fake fswatch ran for hours and no agent could stop them). Every
 * condition must hold: parent is 1; same user; the program or the script it
 * runs (never another argument) is under `/tmp/topics-tt-*` (or its
 * `/private/tmp` twin), the temp folder of a test process
 * (`tests/setup/bun-test-preload.ts`); that folder is gone, or no live test
 * uses it. The preload leaves its pid in `.owner-pid`: a folder without that
 * mark counts as used while any `bun test` is alive. The refusal names the
 * condition that failed.
 *
 * `kill`'s builtin is disabled (so `command kill` hits the wrapper and
 * `builtin kill` fails) and the function is readonly (no `unset -f`); BASH_ENV
 * carries both into `bash -c` children.
 *
 * It is a net against mistakes, not a sandbox: `/bin/kill` by absolute path,
 * `xargs /bin/kill`, `builtin enable kill`, `sh -c`, python or node still
 * reach the kernel directly.
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const MAX_BY_CWD = 20;

export const GUARD = String.raw`#!/bin/bash
# Signal guard for the Topics native engine (see signal-guard.ts).
me=$(basename "$0")
dir=$(cd "$(dirname "$0")" && pwd)
root=$TOPICS_SIGNAL_GUARD_ROOT
ws=$TOPICS_SIGNAL_GUARD_WS
max=__MAX__
clean_path=$(printf '%s' "$PATH" | tr ':' '\n' | grep -vxF "$dir" | paste -sd: -)
real() { PATH=$clean_path type -P "$1"; }

table=$(ps -axo pid=,ppid=,pgid=,uid= 2>/dev/null)
# A detached script outlives the tool's shell: what it started is still below it.
# Not when the guard replaced that shell (exec), nor when the parent is the server
# or runs it: an orphan falls to systemd --user, which hosts every chat.
caller=$PPID
[ "$$" = "$root" ] || printf '%s\n' "$table" | awk -v p="$TOPICS_SIGNAL_GUARD_PROTECT" -v c="$caller" '
  { par[$1]=$2 } END { n=0; while (p!="" && p>1 && n<4096) { if (p==c) exit 0; p=par[p]; n++ } exit 1 }' && caller=""
is_desc() { # $1 pid: descends from the tool's shell, or from the calling process?
  [ -n "$root" ] || return 1
  printf '%s\n' "$table" | awk -v p="$1" -v r="$root" -v c="$caller" '
    { par[$1]=$2 } END { n=0; while (p!="" && p>1 && n<4096) { if (p==r || p==c) exit 0; p=par[p]; n++ } exit 1 }'
}
started_of() { # $1 pid: the start mark, as chat-processes.ts records it
  local s f boot
  if [ -r "/proc/$1/stat" ]; then
    s=$(cat "/proc/$1/stat" 2>/dev/null); read -ra f <<< "$\{s##*) }"
    read -r boot < /proc/sys/kernel/random/boot_id
    echo "$\{boot%%-*}.$\{f[19]}"
  else
    read -ra f <<< "$(LC_ALL=C TZ=UTC ps -o lstart= -p "$1" 2>/dev/null)"
    local IFS=_; echo "$\{f[*]}"
  fi
}
by_chat() { # $1 pid: it, or a process above it, was left running by this chat
  local p=$1 n=0 found=1
  [ -n "$TOPICS_SIGNAL_GUARD_OWNED" ] || return 1
  while [ -n "$p" ] && [ "$p" -gt 1 ] && [ "$n" -lt 4096 ]; do
    [ "$p" = "$TOPICS_SIGNAL_GUARD_PROTECT" ] && return 1 # never the server, nor what it runs
    case " $TOPICS_SIGNAL_GUARD_OWNED " in
      *" $p:"*) case " $TOPICS_SIGNAL_GUARD_OWNED " in *" $p:$(started_of "$p") "*) found=0 ;; esac ;;
    esac
    p=$(printf '%s\n' "$table" | awk -v p="$p" '$1==p {print $2}'); n=$((n+1))
  done
  return $found
}
cwd_of() {
  if [ -e "/proc/$1/cwd" ]; then readlink "/proc/$1/cwd"; else lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1; fi
}
argv_of() { # $1 pid: fills argv
  argv=()
  if [ -r "/proc/$1/cmdline" ]; then
    while IFS= read -r -d '' a; do argv+=("$a"); done 2>/dev/null < "/proc/$1/cmdline"
  else
    read -r -a argv <<< "$(ps -ww -o command= -p "$1" 2>/dev/null)"
  fi
}
test_path() { # $1 path: sets folder when it is inside a test temp folder
  local p=$1 r
  case "$p" in /private/tmp/*) p=$\{p#/private} ;; esac
  case "$p/" in */../*|*/./*|*//*) return 1 ;; esac
  case "$p" in /tmp/topics-tt-?*/?*) ;; *) return 1 ;; esac
  if [ -e "$p" ]; then # a link that leaves the folder does not count
    r=$(readlink -f "$p" 2>/dev/null)
    case "$r" in /private/tmp/*) r=$\{r#/private} ;; esac
    case "$r" in /tmp/topics-tt-?*/?*) p=$r ;; *) return 1 ;; esac
  fi
  r=$\{p#/tmp/}; folder=/tmp/$\{r%%/*}
}
runs_test_file() { # $1 pid: its program, or the script it interprets, is a test's
  local exe
  exe=$(readlink "/proc/$1/exe" 2>/dev/null)
  test_path "$\{exe% (deleted)}" && return 0
  argv_of "$1"
  test_path "$\{argv[0]}" && return 0
  case "$\{argv[0]##*/}" in
    sh|bash|dash|zsh|node|perl|ruby|python*|Python) test_path "$\{argv[1]}" ;;
    bun) if [ "$\{argv[1]}" = run ]; then test_path "$\{argv[2]}"; else test_path "$\{argv[1]}"; fi ;;
    *) return 1 ;;
  esac
}
cwds() { # "pid cwd" of every process
  if [ -d /proc/self ]; then
    ls -l /proc/[0-9]*/cwd 2>/dev/null | sed -n 's|.* /proc/\([0-9]*\)/cwd -> |\1 |p'
  else
    lsof -d cwd -Fpn 2>/dev/null | awk '/^p/ {p=substr($0,2)} /^n/ {print p, substr($0,2)}'
  fi
}
folder_in_use() { # $1 test temp folder: does a live test use it?
  [ -e "$1" ] || return 1
  local owner="" tests t
  tests=$(ps -axww -o pid=,command= 2>/dev/null | grep -E '^ *[0-9]+ +([^ ]*/)?bun +(.* )?test( |$)')
  if [ -f "$1/.owner-pid" ]; then
    read -r owner < "$1/.owner-pid"
    [ -n "$owner" ] && ps -p "$owner" >/dev/null 2>&1 && return 0
  elif [ -n "$tests" ]; then
    return 0
  fi
  [ -n "$tests" ] || return 1
  case "$tests " in *"$\{1##*/}/"*|*"$\{1##*/} "*) return 0 ;; esac
  for t in $(cwds | F="/$\{1##*/}/" awk 'index($0 "/", ENVIRON["F"]) {print $1}'); do
    printf '%s\n' "$tests" | awk -v p="$t" '$1==p {f=1} END {exit !f}' && return 0
  done
  return 1
}
term_only=1
test_orphan() { # $1 pid: else sets why to the condition that failed
  local ppid uid
  read -r ppid uid <<< "$(printf '%s\n' "$table" | awk -v p="$1" '$1==p {print $2, $4}')"
  if ! runs_test_file "$1"; then why="its program or script is not under a topics-tt- temp folder"
  elif [ "$ppid" != 1 ]; then why="its parent is not 1, so it is not an orphan"
  elif [ "$uid" != "$(id -u)" ]; then why="it belongs to another user"
  elif folder_in_use "$folder"; then why="a live test uses $folder"
  elif [ $term_only != 1 ]; then why="an orphan of a test takes TERM only"
  else return 0
  fi
  return 1
}
by_cwd=0
owned() { # $1 pid
  [ "$1" = "$$" ] && return 0
  is_desc "$1" && return 0
  by_chat "$1" && return 0
  if [ -n "$ws" ] && [ "$ws" != "/" ] && [ "$ws" != "$HOME" ]; then
    c=$(cwd_of "$1")
    case "$c/" in "$ws"/*) by_cwd=$((by_cwd+1)); [ "$by_cwd" -le "$max" ] && return 0 ;; esac
  fi
  [ $\{#whys[@]} -lt 12 ] || return 1 # already refused: spare the lookups
  test_orphan "$1" && return 0
  whys+=("$1: $why")
  return 1
}
refused=()
whys=()
check_pids() {
  for p in "$@"; do
    case "$p" in
      -*) g=$\{p#-}; members=$(printf '%s\n' "$table" | awk -v g="$g" '$3==g {print $1}')
          [ -n "$members" ] || { refused+=("$p"); continue; }
          for m in $members; do owned "$m" || { refused+=("$p"); break; }; done ;;
      *) ps -p "$p" >/dev/null 2>&1 || continue; owned "$p" || refused+=("$p") ;;
    esac
  done
}
deny() {
  {
    echo "topics signal guard: refused, no signal sent. $\{#refused[@]} target(s) are not processes of this chat (not started by this command or an earlier one of this chat or its sub-agents, cwd not in the workspace): $\{refused[*]:0:12}"
    echo "You can stop what this chat started, also in an earlier command: kill that exact pid (save \$! when you launch it); one started with run_command or run_script takes stop_process. Anything else is not yours: leave it, or ask the person to stop it. With lsof, put -a between EVERY filter: lsof -tnP -a -iTCP:PORT -sTCP:LISTEN, and check the list before killing it."
    [ $\{#whys[@]} -eq 0 ] || { echo "Not an orphan of a test either:"; printf '  %s\n' "$\{whys[@]}"; }
  } >&2
  exit 1
}

# kill: parse like the bash builtin / BSD kill, keep only process targets.
kill_targets() {
  local opts=1 sig=""
  targets=()
  while [ $# -gt 0 ]; do
    a=$1; shift
    if [ $opts = 1 ]; then
      case "$a" in
        --) opts=0; continue ;;
        -l|-L) return 2 ;;
        -s|-n) sig=$1; shift; continue ;;
        -[0-9]*|-[A-Za-z]*) sig=$\{a#-}; opts=0; continue ;;
      esac
    fi
    opts=0
    case "$a" in
      %*|--) ;;
      *) if [[ "$a" =~ ^-?[0-9]+$ ]]; then targets+=("$a"); else term_only=0; fi ;; # an option not parsed above may change the signal
    esac
  done
  [ "$sig" = "0" ] && return 2
  case "$sig" in ""|15|TERM|SIGTERM|term|sigterm) ;; *) term_only=0 ;; esac
  return 0
}

term_args() { # pkill/killall: any option beyond these may change the signal
  local a
  for a in "$@"; do case "$a" in -f|-x|-15|-TERM|-SIGTERM) ;; -*) term_only=0 ;; esac; done
}

case "$me" in
  kill)
    if [ "$1" = "--check" ]; then shift; kill_targets "$@"; [ $? = 2 ] && exit 0
      check_pids "$\{targets[@]}"; [ $\{#refused[@]} -eq 0 ] || deny; exit 0; fi
    kill_targets "$@"; if [ $? != 2 ]; then check_pids "$\{targets[@]}"; [ $\{#refused[@]} -eq 0 ] || deny; fi
    exec "$(real kill)" "$@" ;;
  pkill)
    term_args "$@"
    args=("$@"); [[ "$\{args[0]}" =~ ^-([0-9]+|[A-Z][A-Z0-9]*)$ ]] && args=("$\{args[@]:1}")
    pids=$("$(real pgrep)" "$\{args[@]}" 2>/dev/null | grep -vx "$$")
    check_pids $pids; [ $\{#refused[@]} -eq 0 ] || deny
    exec "$(real pkill)" "$@" ;;
  killall)
    term_args "$@"
    names=(); skip=0
    for a in "$@"; do
      if [ $skip = 1 ]; then skip=0; continue; fi
      case "$a" in -[cjtu]) skip=1 ;; -*) ;; *) names+=("$a") ;; esac
    done
    pids=""; for n in "$\{names[@]}"; do pids="$pids $("$(real pgrep)" -x "$n" 2>/dev/null)"; done
    check_pids $pids; [ $\{#refused[@]} -eq 0 ] || deny
    exec "$(real killall)" "$@" ;;
esac
echo "topics signal guard: unknown entry $me" >&2; exit 1
`.replace(/\$\\\{/g, "${").replace("__MAX__", String(MAX_BY_CWD));

export const PREAMBLE = String.raw`# Sourced by the native bash tool before the agent's command, and through
# BASH_ENV by every non-interactive bash below it (so 'bash -c' children too).
__tsg_self=$\{BASH_SOURCE[0]}
case "$0" in "$(dirname "$__tsg_self")"/*) return 0 ;; esac  # the guard scripts themselves
if [ -z "$TOPICS_SIGNAL_GUARD_ROOT" ]; then
  export TOPICS_SIGNAL_GUARD_ROOT=$$ TOPICS_SIGNAL_GUARD_WS="$(cd "$1" 2>/dev/null && pwd -P)"
fi
export __tsg_dir=$(cd "$(dirname "$__tsg_self")" && pwd)
export BASH_ENV="$__tsg_self"
case ":$PATH:" in *":$__tsg_dir:"*) ;; *) export PATH="$__tsg_dir:$PATH" ;; esac
# Without the builtin, 'command kill' resolves to the wrapper in PATH and
# 'builtin kill' fails. The function maps job specs (%1) to pids first.
enable -n kill
kill() {
  local a out=()
  for a in "$@"; do case "$a" in %*) out+=($(jobs -p "$a")) ;; *) out+=("$a") ;; esac; done
  "$__tsg_dir/kill" "$\{out[@]}"
}
readonly -f kill
`.replace(/\$\\\{/g, "${");

let installed: string | null = null;

/** Writes the guard scripts once per content version and returns their directory. */
export function signalGuardDir(): string {
  if (installed && existsSync(join(installed, "preamble.sh"))) return installed;
  const hash = createHash("sha256").update(GUARD).update(PREAMBLE).digest("hex").slice(0, 12);
  const dir = join(tmpdir(), `topics-signal-guard-${hash}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of ["kill", "pkill", "killall"]) {
    writeFileSync(join(dir, name), GUARD);
    chmodSync(join(dir, name), 0o755);
  }
  writeFileSync(join(dir, "preamble.sh"), PREAMBLE);
  installed = dir;
  return dir;
}

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The agent's command with the guard sourced in front, on the same line. */
export function guardedCommand(command: string, workspace: string): string {
  return `source ${sq(join(signalGuardDir(), "preamble.sh"))} ${sq(workspace)}; ${command}`;
}
