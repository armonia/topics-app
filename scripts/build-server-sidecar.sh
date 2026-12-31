#!/usr/bin/env bash
# Compile the Bun server into a self-contained sidecar binary for the
# Tauri bundle, named with the Rust target triple Tauri's externalBin expects:
#   desktop-tauri/src-tauri/binaries/topics-server-<triple>[.exe]
#
# The Tauri shell spawns this sidecar on machines with no external launchd server
# (see desktop-tauri/src-tauri/src/lib.rs decide_upstream_and_spawn). It runs with
# NO_TLS + an isolated TOPICS_DATA_DIR, and embeds the DB migrations: Bun reads
# runtime/db/migrations/ while it bundles migrations-embedded.ts (nothing to regenerate).
#
# playwright-core / chromium-bidi / electron are marked EXTERNAL: they're an
# optional server-side CDP fallback, pull unresolvable optional deps into the
# compile, and aren't needed for the standalone build (the native WKWebView pane is
# the primary browser). If a user never triggers Playwright automation, they never
# load.
#
# Usage:
#   scripts/build-server-sidecar.sh <os>
#     <os> = macos | windows | linux   (defaults to the host OS)
# Run from the repo root. Requires `bun` on PATH (and, for macos, `lipo`).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

OUT_DIR="desktop-tauri/src-tauri/binaries"
mkdir -p "$OUT_DIR"

EXTERNALS=(--external playwright-core --external chromium-bidi --external electron)
# NOT server.ts: the entry is a two-branch shim (server/sidecar-entry.ts) so the
# SAME binary can also be the detached ai-bridge daemon when it is spawned with
# `--ai-bridge-daemon`. Without it the installed app has no runtime to run the
# daemon script with, and the old argv started a second server instead.
ENTRY="./server/sidecar-entry.ts"
# Modules started as a Worker are separate entrypoints of the compile, or the
# binary cannot find them at runtime (`server/services/external-sessions.ts`,
# censusWorkerSpec). They resolve relative to the entrypoints' common root, server/.
WORKERS=(./server/lib/external-sessions-worker.ts ./server/lib/home-files-worker.ts ./server/usage/project-quota-worker.ts ./server/usage/quota-use-worker.ts ./server/services/card-autonomy-worker.ts)

OS="${1:-}"
if [ -z "$OS" ]; then
  case "$(uname -s)" in
    Darwin) OS=macos ;;
    Linux)  OS=linux ;;
    *)      OS=windows ;;
  esac
fi

# WHICH SERVER the app starts: `bun` or `rust`. One tracked word, overridable
# for a trial build; the shell's build.rs reads the same two. A `rust` build
# carries both: Bun is what the shell goes back to when Rust does not start.
PROGRAM="${TOPICS_SERVER_PROGRAM:-$(tr -d '[:space:]' < desktop-tauri/src-tauri/server-program)}"
case "$PROGRAM" in
  bun|rust) ;;
  *) echo "unknown server program '$PROGRAM' (want bun|rust)" >&2; exit 1 ;;
esac

# Keep the embedded migrations manifest current before compiling — a stale manifest
# would ship an out-of-date schema into the sidecar. The Rust smoke compiles no
# Bun program, and its job has no Bun at all.
if [ -z "${SMOKE_BIN:-}" ] && [ "$OS:$PROGRAM" != "smoke:rust" ]; then
  bun run scripts/gen-migrations-manifest.ts
fi

# $1 = target triple, $2 = `.exe` or empty. The Rust server, and beside it the
# daemon of the Claude Code chats (tauri.rust-server.conf.json ships both).
build_rust() {
  echo "[sidecar] cargo build (Rust server) for $1"
  cargo build --release --locked --target "$1" --manifest-path server-rs/Cargo.toml
  cargo build --release --locked --target "$1" --manifest-path native/server-claude-code/Cargo.toml --bin topics-ai-bridge
  cp "${CARGO_TARGET_DIR:-server-rs/target}/$1/release/topics-server-rs$2" "$OUT_DIR/topics-server-rust-$1$2"
  cp "${CARGO_TARGET_DIR:-native/server-claude-code/target}/$1/release/topics-ai-bridge$2" "$OUT_DIR/topics-ai-bridge-$1$2"
}

compile() {
  # $1 = bun --target, $2 = output path
  echo "[sidecar] bun build --compile --target=$1 -> $2"
  local assets=()
  local runtime=()
  if [ -f native/topics_native.node ]; then
    assets+=(--asset ./native/topics_native.node)
    echo "[sidecar] embedding native addon"
  fi
  if [ "$1" = "bun-darwin-x64" ] && [ -n "${BUN_DARWIN_X64_EXECUTABLE:-}" ]; then
    runtime+=(--compile-executable-path="$BUN_DARWIN_X64_EXECUTABLE")
  fi
  # `${a[@]+"${a[@]}"}`: an empty array under `set -u` is an error in the
  # bash 3.2 that macOS ships (and the CI runner uses).
  bun build --compile --target="$1" "${EXTERNALS[@]}" ${assets[@]+"${assets[@]}"} ${runtime[@]+"${runtime[@]}"} "$ENTRY" "${WORKERS[@]}" --outfile "$2"
}

# ── smoke: build a HOST binary and run it in FULL isolation, then verify + clean up.
#
# DANGER the isolation guards against: the PTY-bridge socket is md5(cwd) when
# DATA_DIR is unset (server/routes/terminal.ts). Running a sidecar from the repo
# root with a bare cwd hashes to the SAME socket as a live launchd/dev server and
# reconcile-kills its live PTYs (the 2026-07-02 incident). So EVERY manual smoke
# MUST run through this path — it sets a private socket, DATA_DIR, HOME, a high port,
# AND the standalone kill-switch, and never runs from the repo cwd's default socket.
if [ "$OS" = "smoke" ] && [ "$PROGRAM" = "rust" ]; then
  # The same isolation as the Bun smoke below, and the variables the shell sets.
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
  cleanup_smoke() { kill "$SMOKE_PID" 2>/dev/null; wait "$SMOKE_PID" 2>/dev/null || true; echo "[smoke] work folder: $WORK"; }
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

if [ "$OS" = "smoke" ]; then
  # The host's own target: CI smokes the three shipped systems (sidecar-smoke.yml),
  # and Git Bash on Windows reports MINGW*/MSYS*, which used to fall to linux-x64.
  ARCH="$(uname -m | grep -qE 'arm64|aarch64' && echo arm64 || echo x64)"
  EXE=""
  case "$(uname -s)" in
    Darwin) HOST_TARGET="bun-darwin-$ARCH" ;;
    Linux)  HOST_TARGET="bun-linux-$ARCH" ;;
    *)      HOST_TARGET="bun-windows-x64"; EXE=".exe" ;;
  esac
  WORK="$(mktemp -d)"
  # SMOKE_BIN: smoke a binary that already exists (the one inside the signed bundle) instead of building one.
  BIN="${SMOKE_BIN:-$WORK/topics-server-smoke$EXE}"
  PORT="${SMOKE_PORT:-13460}"
  SOCK="/tmp/sidecar-smoke-$$-$RANDOM.sock"
  if [ -z "${SMOKE_BIN:-}" ]; then
    echo "[smoke] compiling host binary ($HOST_TARGET) -> $BIN"
    ASSETS=()
    if [ -f native/topics_native.node ]; then ASSETS+=(--asset ./native/topics_native.node); fi
    bun build --compile --target="$HOST_TARGET" "${EXTERNALS[@]}" ${ASSETS[@]+"${ASSETS[@]}"} "$ENTRY" "${WORKERS[@]}" --outfile "$BIN"
  fi
  # Worker entrypoints load only when spawned: prove it on the binary itself.
  echo "[smoke] census worker selftest"
  if ! HOME="$WORK/fakehome" "$BIN" --census-worker-selftest; then echo "[smoke] FAIL: the census worker does not run in the binary"; exit 1; fi
  echo "[smoke] launching ISOLATED: port=$PORT socket=$SOCK data=$WORK/data home=$WORK/home (bridge DISABLED)"
  NO_TLS=1 BUN_PORT="$PORT" SERVER_HOST=127.0.0.1 \
    TOPICS_DATA_DIR="$WORK/data" DATA_DIR="$WORK/data/data" TOPICS_HOME="$WORK/home" \
    TOPICS_PTY_SOCKET="$SOCK" TOPICS_DISABLE_PTY_BRIDGE=1 TOPICS_EMBEDDED=1 HOME="$WORK/fakehome" \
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
    rm -f "$SOCK" || true
  }
  trap cleanup_smoke EXIT
  # Wait for the API.
  ok=""
  for _ in $(seq 1 "${SMOKE_TRIES:-60}"); do
    if curl -s -o /dev/null "http://127.0.0.1:$PORT/api/topics" 2>/dev/null; then ok=1; break; fi
    sleep 0.25
  done
  if [ -z "$ok" ]; then echo "[smoke] FAIL: server never answered"; tail -30 "$WORK/smoke.log"; exit 1; fi
  topics_code="$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/api/topics)"
  sessions_code="$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/api/terminal/sessions)"
  echo "[smoke] /api/topics: $topics_code"
  echo "[smoke] /api/terminal/sessions (expect 503 standalone): $sessions_code"
  # The recorder is embedded in the binary (a type:"text" import): a file read from
  # disk would pass in dev and answer empty here, which nothing else in this smoke sees.
  # Status AND size: an error answer carries a JSON body, so bytes alone would pass.
  recorder_code="$(curl -s -o "$WORK/recorder.js" -w '%{http_code}' http://127.0.0.1:$PORT/api/browser/recorder.js)"
  recorder_bytes="$(wc -c < "$WORK/recorder.js" | tr -d ' ')"
  echo "[smoke] /api/browser/recorder.js: $recorder_code, $recorder_bytes bytes (expect 200, > 0)"
  # The binary's stdout reaches the file after it already answers: grepping at
  # once read an empty log 4 times in 6 (T12, both Buns). Wait up to 5 s for it.
  for _ in $(seq 1 20); do
    grep -qE "embedded migration|All migrations" "$WORK/smoke.log" && break
    sleep 0.25
  done
  echo "[smoke] migrations line:"; grep -E "embedded migration|All migrations" "$WORK/smoke.log" | head -1
  # A gate, not a printout (CI runs it on every server change): a schema that did
  # not build answers 500, and a 200 on the sessions route means the bridge is live.
  fail=""
  [ "$topics_code" = "200" ] || fail="/api/topics answered $topics_code"
  [ "$sessions_code" = "503" ] || fail="${fail:+$fail; }/api/terminal/sessions answered $sessions_code"
  { [ "$recorder_code" = "200" ] && [ "$recorder_bytes" -gt 0 ]; } || fail="${fail:+$fail; }/api/browser/recorder.js answered $recorder_code with $recorder_bytes bytes"
  grep -qE "embedded migration|All migrations" "$WORK/smoke.log" || fail="${fail:+$fail; }no migrations line in the log"
  grep -qi "PTY bridge daemon" "$WORK/smoke.log" && fail="${fail:+$fail; }the standalone binary reached a PTY bridge"
  if [ -n "$fail" ]; then echo "[smoke] FAIL: $fail"; tail -30 "$WORK/smoke.log"; exit 1; fi
  echo "[smoke] OK"
  exit 0
fi

case "$OS" in
  macos)
    # Universal (arm64 + x86_64), matching the universal .app. lipo the two slices.
    compile bun-darwin-arm64 "$OUT_DIR/topics-server-aarch64-apple-darwin"
    compile bun-darwin-x64   "$OUT_DIR/topics-server-x86_64-apple-darwin"
    lipo -create \
      "$OUT_DIR/topics-server-aarch64-apple-darwin" \
      "$OUT_DIR/topics-server-x86_64-apple-darwin" \
      -output "$OUT_DIR/topics-server-universal-apple-darwin"
    # Tauri's externalBin for `--target universal-apple-darwin` looks for the
    # -universal-apple-darwin suffix; the per-arch slices can stay (harmless) but
    # the universal one is what the bundle picks up.
    chmod +x "$OUT_DIR"/topics-server-*-apple-darwin
    echo "[sidecar] universal:"
    lipo -info "$OUT_DIR/topics-server-universal-apple-darwin"
    ;;
  windows)
    compile bun-windows-x64 "$OUT_DIR/topics-server-x86_64-pc-windows-msvc.exe"
    ;;
  linux)
    compile bun-linux-x64 "$OUT_DIR/topics-server-x86_64-unknown-linux-gnu"
    chmod +x "$OUT_DIR/topics-server-x86_64-unknown-linux-gnu"
    ;;
  *)
    echo "unknown OS '$OS' (want macos|windows|linux)" >&2
    exit 1
    ;;
esac

# The Bun server above ships in every build; a `rust` one adds the Rust server.
if [ "$PROGRAM" = "rust" ]; then
  case "$OS" in
    macos)
      build_rust aarch64-apple-darwin ""
      build_rust x86_64-apple-darwin ""
      for name in topics-server-rust topics-ai-bridge; do
        lipo -create "$OUT_DIR/$name-aarch64-apple-darwin" "$OUT_DIR/$name-x86_64-apple-darwin" \
          -output "$OUT_DIR/$name-universal-apple-darwin"
      done ;;
    windows) build_rust x86_64-pc-windows-msvc .exe ;;
    linux) build_rust x86_64-unknown-linux-gnu "" ;;
    *) echo "unknown OS '$OS' (want macos|windows|linux)" >&2; exit 1 ;;
  esac
fi

echo "[sidecar] done:"
ls -lh "$OUT_DIR"
