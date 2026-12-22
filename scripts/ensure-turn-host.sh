#!/bin/bash
# Builds the Rust turn host (native/turn-host) of a tree when its release binary
# is missing or older than one of its sources (src/**, Cargo.toml, Cargo.lock).
#
# WHY. Native turns run only in that binary (server/providers/native/detached-turn.ts
# `turnHostBinary`). It is a build artefact, so a fresh checkout, a fallback tree or
# a release folder is born without it, and a source change leaves the old one behind.
# start-prod.sh calls this before every server launch and release.sh before a release
# goes read-only. When the build cannot happen the server starts anyway and each
# native turn fails in the chat with the reason (TurnHostStartError): there is no
# fallback to another runtime on purpose, a hidden one would look fine until it was not.
#
# Usage: scripts/ensure-turn-host.sh [<tree>]     (default: the tree this script is in)
# Env:
#   TOPICS_TURN_HOST_BUILD_CMD   build command, run in <tree>/native/turn-host
#                                (default: cargo build --release -j 4)
#   TOPICS_TURN_HOST_TARGET_DIR  shared cargo target dir: the build goes there and the
#                                binary is copied into the tree (release folders, so
#                                each one does not compile the dependencies again)
# Exit: 0 binary up to date or built · 1 not built (reason in the output).
set -u

tree="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)}"
crate="$tree/native/turn-host"
bin="$crate/target/release/turn-host"
# A failed build leaves this behind: the same sources are not built again on every
# crash relaunch of the server, only once one of them changes.
failed="$crate/target/.ensure-failed"

say() { echo "[turn-host] $*"; }

[ -f "$crate/Cargo.toml" ] || { say "no native/turn-host in $tree: nothing to build"; exit 0; }

# The first source newer than $1, empty when none is.
newer_source() {
  find "$crate/src" "$crate/Cargo.toml" "$crate/Cargo.lock" -type f -newer "$1" -print 2>/dev/null | head -1
}

if [ -x "$bin" ]; then
  stale=$(newer_source "$bin")
  [ -z "$stale" ] && exit 0
  say "binary older than ${stale#"$crate/"}: rebuilding"
else
  say "binary missing at $bin: building"
fi

# This script counts as a source of the marker: a fix to the build step retries.
if [ -f "$failed" ] && [ -z "$(newer_source "$failed")" ] && [ ! "${BASH_SOURCE[0]}" -nt "$failed" ]; then
  say "NOT BUILT: the last build of these same sources failed (log: $failed). Native turns will fail in the chat until a source changes or the marker is removed."
  exit 1
fi

cmd="${TOPICS_TURN_HOST_BUILD_CMD:-}"
if [ -z "$cmd" ]; then
  # launchd's PATH does not carry rustup's folder.
  cargo=$(command -v cargo 2>/dev/null || true)
  [ -z "$cargo" ] && [ -x "$HOME/.cargo/bin/cargo" ] && cargo="$HOME/.cargo/bin/cargo"
  if [ -z "$cargo" ]; then
    say "NOT BUILT: cargo is not installed (https://rustup.rs). The server starts anyway; native turns will fail in the chat until the binary exists."
    exit 1
  fi
  cmd="\"$cargo\" build --release -j 4"
fi

# A release folder is read-only once built: open the crate folder for the build only.
lock_again=""
if [ ! -w "$crate" ] || { [ -d "$crate/target" ] && [ ! -w "$crate/target" ]; }; then
  chmod u+w "$crate" && { [ ! -d "$crate/target" ] || chmod -R u+w "$crate/target"; } \
    || { say "NOT BUILT: $crate is read-only and could not be opened"; exit 1; }
  lock_again=1
fi
mkdir -p "$crate/target"

log=$(mktemp "${TMPDIR:-/tmp}/turn-host-build.XXXXXX")
started=$(date +%s)
if [ -n "${TOPICS_TURN_HOST_TARGET_DIR:-}" ]; then
  (cd "$crate" && CARGO_TARGET_DIR="$TOPICS_TURN_HOST_TARGET_DIR" /bin/bash -c "$cmd") >"$log" 2>&1
  code=$?
  if [ "$code" = 0 ]; then
    mkdir -p "$(dirname "$bin")" && cp "$TOPICS_TURN_HOST_TARGET_DIR/release/turn-host" "$bin" || code=1
  fi
else
  # Pinned to the crate: a CARGO_TARGET_DIR inherited from the environment would
  # put the binary where the server never looks for it.
  (cd "$crate" && CARGO_TARGET_DIR="$crate/target" /bin/bash -c "$cmd") >"$log" 2>&1
  code=$?
fi
# A build that exits 0 without leaving a binary is still a failure.
if [ "$code" = 0 ] && [ ! -x "$bin" ]; then
  echo "the build exited 0 but left no executable at $bin" >>"$log"
  code=1
fi

if [ "$code" = 0 ]; then
  # Cargo leaves the binary alone when it judges it fresh (a source touched with no
  # change): stamp it, or every launch would build again.
  touch "$bin"
  rm -f "$failed"
  say "built in $(( $(date +%s) - started ))s: $bin"
else
  cp "$log" "$failed" 2>/dev/null
  say "NOT BUILT (exit $code): the server starts anyway, native turns will fail in the chat. Last lines of the build:"
  tail -20 "$log" | sed 's/^/[turn-host]   /'
fi
rm -f "$log"
[ -n "$lock_again" ] && chmod -R a-w "$crate"
[ "$code" = 0 ]
