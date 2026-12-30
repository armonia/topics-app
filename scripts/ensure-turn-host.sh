#!/bin/bash
# Builds the Rust turn host (native/turn-host) of a tree when its release binary
# is missing or older than one of its sources (src/**, Cargo.toml, Cargo.lock, and
# the crates it builds on, native/server-js and server-rules).
#
# WHY. Every native turn runs in that binary and nowhere else. It is a build
# artefact, so a fresh checkout, a fallback tree or a release folder is born without
# it, and a source change leaves the old one behind. start-prod.sh calls this before
# every server launch, the server again at boot (turn-host-binary.ts), and a release
# folder builds it at `bun install` (release-turn-host.ts). When the build cannot
# happen the server starts anyway: an older binary, if there is one, keeps serving;
# with none every native turn fails in its chat with the reason.
#
# Usage: scripts/ensure-turn-host.sh [<tree>]     (default: the tree this script is in)
# Env:
#   TOPICS_TURN_HOST_BUILD_CMD   build command, run in <tree>/native/turn-host
#                                (default: cargo build --release -j 4)
#   TOPICS_TURN_HOST_TARGET_DIR  shared cargo target dir: the build goes there and the
#                                binary is copied into the tree (release folders, so
#                                each one does not compile the dependencies again).
#                                The binary is also kept there under the hash of its
#                                sources: a tree with the same ones copies it
#   TOPICS_TURN_HOST_RETRY_MIN   minutes a failed build is not repeated (default: 10)
#   TOPICS_TURN_HOST_INSTALL_CARGO=1  no cargo: install it with rustup first (the cloud
#                                nodes, whose image has none)
# Exit: 0 binary up to date or built · 1 not built (reason in the output).
set -u

tree="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)}"
crate="$tree/native/turn-host"
# The path dependencies of the crate, relative to it: their sources are sources too.
deps=""
for dep in server-js server-rules; do
  [ -d "$crate/../$dep" ] && deps="$deps ../$dep/src ../$dep/Cargo.toml"
done
bin="$crate/target/release/turn-host"
# A failed build leaves this behind: the same sources are not built again on every
# crash relaunch of the server. It holds for a while only, because what broke a
# build may be gone later with no source touched (network, disk full).
failed="$crate/target/.ensure-failed"
retry_after_min="${TOPICS_TURN_HOST_RETRY_MIN:-10}"

say() { echo "[turn-host] $*"; }
# What the server is left with when there is no new build.
without() {
  if [ -x "$bin" ]; then echo "The older binary keeps serving the turns."; else echo "NO BINARY: every native turn fails until it is built."; fi
}

[ -f "$crate/Cargo.toml" ] || { say "no native/turn-host in $tree: nothing to build"; exit 0; }

# The first source newer than $1, empty when none is.
newer_source() {
  (cd "$crate" && find src Cargo.toml Cargo.lock $deps -type f -newer "$1" -print 2>/dev/null | head -1)
}

if [ -x "$bin" ]; then
  stale=$(newer_source "$bin")
  [ -z "$stale" ] && exit 0
  say "binary older than $stale: rebuilding"
else
  say "binary missing at $bin: building"
fi

# WHY. Cargo judges a source by its path, and every release folder has a new one: six
# releases with the same sources spent 111 to 761 s each linking the same binary (27-28/12).
# Empty with no shared dir, or when the sources cannot be hashed: then it is built.
sha256() { if command -v shasum >/dev/null 2>&1; then shasum -a 256; else sha256sum; fi; }
kept=""
if [ -n "${TOPICS_TURN_HOST_TARGET_DIR:-}" ]; then
  # .cargo/config.toml of the tree is read by the build too.
  config=../../.cargo/config.toml
  [ -f "$crate/$config" ] || config=""
  key=$(set -o pipefail; cd "$crate" && find src Cargo.toml Cargo.lock $deps $config -type f \
    | LC_ALL=C sort | while IFS= read -r file; do printf '%s ' "$file"; sha256 <"$file" || exit 1; done | sha256 | cut -d' ' -f1) || key=""
  [ -n "$key" ] && kept="$TOPICS_TURN_HOST_TARGET_DIR/by-source/$key"
fi
reuse=""
[ -n "$kept" ] && [ -x "$kept" ] && reuse=1

# This script counts as a source of the marker: a fix to the build step retries.
if [ -z "$reuse" ] && [ -f "$failed" ] && [ -z "$(newer_source "$failed")" ] && [ ! "${BASH_SOURCE[0]}" -nt "$failed" ] \
  && [ -z "$(find "$failed" -mmin "+$retry_after_min" 2>/dev/null)" ]; then
  say "NOT BUILT: the last build of these same sources failed (log: $failed). $(without) It is tried again when a source changes, after $retry_after_min minutes, or once the marker is removed."
  exit 1
fi

cmd="${TOPICS_TURN_HOST_BUILD_CMD:-}"
if [ -z "$reuse" ] && [ -z "$cmd" ]; then
  # launchd's PATH does not carry rustup's folder.
  cargo=$(command -v cargo 2>/dev/null || true)
  [ -z "$cargo" ] && [ -x "$HOME/.cargo/bin/cargo" ] && cargo="$HOME/.cargo/bin/cargo"
  if [ -z "$cargo" ] && [ "${TOPICS_TURN_HOST_INSTALL_CARGO:-}" = 1 ]; then
    say "cargo is not installed: installing it with rustup"
    curl -fsSL --retry 3 https://sh.rustup.rs | sh -s -- -y --profile minimal --no-modify-path >/dev/null 2>&1
    [ -x "$HOME/.cargo/bin/cargo" ] && cargo="$HOME/.cargo/bin/cargo"
  fi
  if [ -z "$cargo" ]; then
    say "NOT BUILT: cargo is not installed (https://rustup.rs). $(without)"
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

# Copied aside and renamed into place: a turn starting meanwhile gets the old
# binary or the new one, never half a file, and a running host keeps its own.
install_binary() { # install_binary <from> <to>
  mkdir -p "$(dirname "$2")" && cp "$1" "$2.new.$$" && mv -f "$2.new.$$" "$2" || { rm -f "$2.new.$$"; return 1; }
}

log=$(mktemp "${TMPDIR:-/tmp}/turn-host-build.XXXXXX")
started=$(date +%s)
if [ -n "$reuse" ]; then
  install_binary "$kept" "$bin" >"$log" 2>&1
  code=$?
elif [ -n "${TOPICS_TURN_HOST_TARGET_DIR:-}" ]; then
  (cd "$crate" && CARGO_TARGET_DIR="$TOPICS_TURN_HOST_TARGET_DIR" /bin/bash -c "$cmd") >"$log" 2>&1
  code=$?
  if [ "$code" = 0 ]; then
    install_binary "$TOPICS_TURN_HOST_TARGET_DIR/release/turn-host" "$bin" || code=1
    # Not kept: the next release builds it again, this one is fine. The newest three stay.
    if [ "$code" = 0 ] && [ -n "$kept" ] && install_binary "$bin" "$kept"; then
      ls -1t "$(dirname "$kept")" | tail -n +4 | while IFS= read -r old; do rm -f "$(dirname "$kept")/$old"; done
    fi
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
  if [ -n "$reuse" ]; then say "same sources as an earlier build, copied: $bin"; else say "built in $(( $(date +%s) - started ))s: $bin"; fi
else
  cp "$log" "$failed" 2>/dev/null
  say "NOT BUILT (exit $code): $(without) Last lines of the build:"
  tail -20 "$log" | sed 's/^/[turn-host]   /'
fi
rm -f "$log"
[ -n "$lock_again" ] && chmod -R a-w "$crate"
[ "$code" = 0 ]
