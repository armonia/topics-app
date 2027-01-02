#!/usr/bin/env bash
# Build the server of the Tauri bundle and the daemon of its Claude Code chats,
# named with the Rust target triple Tauri's externalBin expects:
#   desktop-tauri/src-tauri/binaries/topics-server-rust-<triple>[.exe]
#   desktop-tauri/src-tauri/binaries/topics-ai-bridge-<triple>[.exe]
#
# The Tauri shell spawns the server on machines with no external server
# (see desktop-tauri/src-tauri/src/sidecar_boot.rs decide_upstream_and_spawn). It
# runs with NO_TLS + an isolated TOPICS_DATA_DIR.
#
# Usage:
#   scripts/build-server-sidecar.sh <os>
#     <os> = macos | windows | linux | smoke   (defaults to the host OS)
# `smoke` builds for the host, starts the server in isolation and checks its
# answers; SMOKE_BIN smokes a binary that already exists instead.
# Run from the repo root. Requires `cargo` on PATH (and, for macos, `lipo`).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

OUT_DIR="desktop-tauri/src-tauri/binaries"
mkdir -p "$OUT_DIR"

OS="${1:-}"
if [ -z "$OS" ]; then
  case "$(uname -s)" in
    Darwin) OS=macos ;;
    Linux)  OS=linux ;;
    *)      OS=windows ;;
  esac
fi

# $1 = target triple, $2 = `.exe` or empty. The Rust server, and beside it the
# daemon of the Claude Code chats (tauri.conf.json ships both).
build_rust() {
  echo "[sidecar] cargo build (Rust server) for $1"
  cargo build --release --locked --target "$1" --manifest-path server-rs/Cargo.toml
  cargo build --release --locked --target "$1" --manifest-path native/server-claude-code/Cargo.toml --bin topics-ai-bridge
  cp "${CARGO_TARGET_DIR:-server-rs/target}/$1/release/topics-server-rs$2" "$OUT_DIR/topics-server-rust-$1$2"
  cp "${CARGO_TARGET_DIR:-native/server-claude-code/target}/$1/release/topics-ai-bridge$2" "$OUT_DIR/topics-ai-bridge-$1$2"
}

if [ "$OS" = "smoke" ]; then
  # FULL ISOLATION and the variables the shell sets: private data dir and home, a
  # high port and the terminal kill-switch, so a live server is never touched.
  # The work folder is left in the system's temporary directory and named.
  # SMOKE_BIN: smoke a binary that already exists (the one inside the signed
  # bundle) instead of building one.
  BIN="${SMOKE_BIN:-}"
  if [ -z "$BIN" ]; then
    EXE=""
    case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) EXE=".exe" ;; esac
    TRIPLE="$(rustc -vV | sed -n 's/^host: //p' | tr -d '\r')"
    build_rust "$TRIPLE" "$EXE"
    BIN="$OUT_DIR/topics-server-rust-$TRIPLE$EXE"
  fi
  WORK="$(mktemp -d)"
  PORT="${SMOKE_PORT:-13460}"
  mkdir -p "$WORK/data" "$WORK/fakehome"
  env NO_TLS=1 BUN_PORT="$PORT" SERVER_HOST=127.0.0.1 TOPICS_RUST_SOLO=1 TOPICS_FRONT_ROOT="$WORK/data" \
    TOPICS_DATA_DIR="$WORK/data" DATA_DIR="$WORK/data/data" TOPICS_HOME="$WORK/home" \
    TOPICS_DISABLE_PTY_BRIDGE=1 TOPICS_EMBEDDED=1 TOPICS_APP_VERSION=0.0.0-smoke \
    HOME="$WORK/fakehome" USERPROFILE="$WORK/fakehome" \
    "$BIN" > "$WORK/smoke.log" 2>&1 &
  SMOKE_PID=$!
  # Wait for the binary to exit before removing its data dir: one still writing
  # there made `rm -rf` fail ("Directory not empty") and the smoke exit 1.
  # The verdict is already printed when this runs, so the binary's own exit status
  # is not one: on Windows `kill` is TerminateProcess, no SIGTERM handler runs,
  # `wait` reports 143 and `set -e` turned a passed smoke into exit 143.
  # Nor is removing the temp dir: Windows keeps the dead .exe locked for a moment
  # after `wait`, and `rm -rf` answered "Device or resource busy" on a passed
  # smoke. Retry briefly, then leave the folder behind (RELEASE-SMOKE-01).
  cleanup_smoke() {
    kill "$SMOKE_PID" 2>/dev/null || true
    wait "$SMOKE_PID" 2>/dev/null || true
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      rm -rf "$WORK" 2>/dev/null && break
      sleep 0.5
    done
    [ ! -e "$WORK" ] || echo "[smoke] temp dir still locked, left behind: $WORK" >&2
  }
  trap cleanup_smoke EXIT
  ok=""
  for _ in $(seq 1 "${SMOKE_TRIES:-120}"); do
    if curl -s -o /dev/null "http://127.0.0.1:$PORT/api/topics" 2>/dev/null; then ok=1; break; fi
    sleep 0.25
  done
  if [ -z "$ok" ]; then echo "[smoke] FAIL: server never answered"; tail -30 "$WORK/smoke.log"; exit 1; fi
  topics_code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/topics")"
  version="$(curl -s "http://127.0.0.1:$PORT/api/version")"
  echo "[smoke] /api/topics: $topics_code"
  echo "[smoke] /api/version: $version"
  fail=""
  [ "$topics_code" = "200" ] || fail="/api/topics answered $topics_code"
  case "$version" in *0.0.0-smoke*) ;; *) fail="${fail:+$fail; }/api/version does not name the version of the shell" ;; esac
  if [ -n "$fail" ]; then echo "[smoke] FAIL: $fail"; tail -30 "$WORK/smoke.log"; exit 1; fi
  echo "[smoke] OK"
  exit 0
fi

case "$OS" in
  macos)
    # Universal (arm64 + x86_64), matching the universal .app. lipo the two slices.
    build_rust aarch64-apple-darwin ""
    build_rust x86_64-apple-darwin ""
    for name in topics-server-rust topics-ai-bridge; do
      lipo -create "$OUT_DIR/$name-aarch64-apple-darwin" "$OUT_DIR/$name-x86_64-apple-darwin" \
        -output "$OUT_DIR/$name-universal-apple-darwin"
      echo "[sidecar] universal:"
      lipo -info "$OUT_DIR/$name-universal-apple-darwin"
    done ;;
  windows) build_rust x86_64-pc-windows-msvc .exe ;;
  linux) build_rust x86_64-unknown-linux-gnu "" ;;
  *) echo "unknown OS '$OS' (want macos|windows|linux)" >&2; exit 1 ;;
esac

echo "[sidecar] done:"
ls -lh "$OUT_DIR"
