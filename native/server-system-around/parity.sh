#!/bin/sh
# Bun against Rust, one area at a time: each file replaces some Bun modules with
# `mock.module`, which lasts for the whole process, so they cannot share one run.
set -e
here=$(cd "$(dirname "$0")" && pwd)
cargo build --manifest-path "$here/Cargo.toml" --bins
cd "$here/../.."
for area in security integrations processes housekeeping product; do
  echo "== $area"
  bun test --timeout 30000 "./native/server-system-around/parity_$area.test.ts"
done
echo "== processes, the cases of Bun's tests"
bun test ./native/server-system-around/parity_processes_bun_cases.test.ts
echo "== the administrator's anchor of the person's key"
bun test ./native/server-system-around/person_key_admin_anchor.test.ts
