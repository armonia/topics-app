#!/bin/bash
# Run from the work directory: rn/ is the checkout, clippy/ receives the reports.
S=$PWD
export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-$S/target} CARGO_INCREMENTAL=0 CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_TEST_DEBUG=0
mkdir -p clippy; rm -f clippy/status.txt
# tauri-build refuses to run without its sidecars: empty placeholders are enough to lint.
for b in topics-server pty-bridge webrtc-bridge turn-host; do
  mkdir -p rn/desktop-tauri/src-tauri/binaries; touch rn/desktop-tauri/src-tauri/binaries/$b-x86_64-unknown-linux-gnu
done
git -C rn ls-files '*Cargo.toml' | xargs -n1 dirname > crates.txt
while read d; do
  n=$(echo $d | tr / _)
  L=--locked; case $d in *bun-glob|tools/wv2probe) L=;; esac   # no committed lock file
  (cd rn/$d && cargo clippy $L --all-targets --message-format=json -- -A clippy::all -W clippy::perf -W clippy::suspicious -W clippy::correctness -W clippy::await_holding_lock -W clippy::large_futures -W clippy::redundant_clone) > clippy/$n.json 2> clippy/$n.err
  echo "$d $?" >> clippy/status.txt
  [ -z "$L" ] && rm -f rn/$d/Cargo.lock
done < crates.txt
