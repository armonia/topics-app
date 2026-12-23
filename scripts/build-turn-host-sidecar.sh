#!/usr/bin/env bash
# Compile the Rust turn host (native/turn-host) into a sidecar binary named with
# the Rust target triple Tauri's externalBin expects:
#   desktop-tauri/src-tauri/binaries/turn-host-<triple>[.exe]
#
# WHY it ships in the bundle: native turns run only in this binary
# (server/providers/native/turn-host-binary.ts `turnHostBinary`). An installed app has
# no source tree to build it from, so the compiled server looks for it beside its
# own executable, where Tauri puts every externalBin. Without it every native turn
# fails in the chat with "the turn host binary is missing".
#
# macOS builds a UNIVERSAL binary (arm64 + x86_64 via lipo) to match the universal
# .app, as scripts/build-pty-bridge.sh does.
#
# Usage:
#   scripts/build-turn-host-sidecar.sh <os>       # os = macos | windows | linux (default: host)
# Run from the repo root. Requires the Rust toolchain (cargo); macOS needs both apple
# targets (rustup target add aarch64-apple-darwin x86_64-apple-darwin).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

CRATE_DIR="native/turn-host"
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

# Build one target and copy its binary out with the triple-suffixed name.
#   $1 = rust target triple, $2 = output basename (with .exe on windows)
build_target() {
  local triple="$1" out="$2"
  echo "[turn-host] cargo build --release --target $triple"
  ( cd "$CRATE_DIR" && cargo build --release --locked --target "$triple" )
  local bin="$CRATE_DIR/target/$triple/release/turn-host"
  [ -f "$bin" ] || bin="$bin.exe"
  [ -x "$bin" ] || { echo "[turn-host] no executable at $bin" >&2; exit 1; }
  cp "$bin" "$OUT_DIR/$out"
  [ "${out##*.}" = "exe" ] || chmod +x "$OUT_DIR/$out"
}

case "$OS" in
  macos)
    build_target aarch64-apple-darwin turn-host-aarch64-apple-darwin
    build_target x86_64-apple-darwin  turn-host-x86_64-apple-darwin
    lipo -create \
      "$OUT_DIR/turn-host-aarch64-apple-darwin" \
      "$OUT_DIR/turn-host-x86_64-apple-darwin" \
      -output "$OUT_DIR/turn-host-universal-apple-darwin"
    chmod +x "$OUT_DIR"/turn-host-*-apple-darwin
    lipo "$OUT_DIR/turn-host-universal-apple-darwin" -verify_arch arm64 x86_64
    # It starts: an empty pool sees stdin close and exits 0.
    "$OUT_DIR/turn-host-universal-apple-darwin" --pool </dev/null
    ;;
  linux)
    build_target x86_64-unknown-linux-gnu turn-host-x86_64-unknown-linux-gnu
    ;;
  windows)
    build_target x86_64-pc-windows-msvc turn-host-x86_64-pc-windows-msvc.exe
    ;;
  *)
    echo "unknown OS '$OS' (want macos|windows|linux)" >&2
    exit 1
    ;;
esac

echo "[turn-host] done:"
ls -lh "$OUT_DIR"/turn-host-* 2>/dev/null || true
