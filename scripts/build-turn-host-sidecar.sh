#!/usr/bin/env bash
# The Rust turn host as a Tauri sidecar, macOS only: arm64 + x86_64, then lipo.
# It ships beside the app executable; which host runs a turn is decided elsewhere.
# Anything missing fails the release build.
set -euo pipefail

[ "${1:-macos}" = macos ] || { echo "[turn-host] only macOS is bundled, got '$1'" >&2; exit 1; }

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CRATE_DIR="$ROOT/native/turn-host"
OUT_DIR="$ROOT/desktop-tauri/src-tauri/binaries"
mkdir -p "$OUT_DIR"

for triple in aarch64-apple-darwin x86_64-apple-darwin; do
  echo "[turn-host] cargo build --release --target $triple"
  ( cd "$CRATE_DIR" && cargo build --release --locked --target "$triple" )
  bin="$CRATE_DIR/target/$triple/release/turn-host"
  [ -x "$bin" ] || { echo "[turn-host] no executable at $bin" >&2; exit 1; }
  cp "$bin" "$OUT_DIR/turn-host-$triple"
done

universal="$OUT_DIR/turn-host-universal-apple-darwin"
lipo -create "$OUT_DIR/turn-host-aarch64-apple-darwin" "$OUT_DIR/turn-host-x86_64-apple-darwin" -output "$universal"
chmod +x "$OUT_DIR"/turn-host-*-apple-darwin
lipo "$universal" -verify_arch arm64 x86_64
# It starts: an empty pool sees stdin close and exits 0.
"$universal" --pool </dev/null
echo "[turn-host] universal: $(lipo -archs "$universal")"
