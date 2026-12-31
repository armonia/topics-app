#!/usr/bin/env bash
# What a task container needs to run the server of production, in one tarball.
# Compiles nothing. Runs on linux-x64 with patchelf (pip install patchelf).
#
#   make-bundle.sh <topics-server-rs> <turn-host> <node> <out.tgz>
#
# The programs come from the release to measure (README, "The bundle"). They are
# built on Ubuntu 24.04 and half of the task images have an older libc: the
# loader and the libraries of this machine go along, and the programs are told to
# use those. What the agent starts keeps the libraries of its image.
set -euo pipefail
[ $# = 4 ] || { sed -n 2,6p "$0" >&2; exit 2; }
ROOT=/opt/topics-bench # the same as in topics_agent.py
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="$(realpath -m "$4")"
WORK="$(mktemp -d /tmp/topics-bundle.XXXXXX)"
trap 'find "$WORK" -delete' EXIT
mkdir -p "$WORK/bin" "$WORK/lib" "$WORK/app"
install -m 755 "$1" "$WORK/bin/topics-server-rs"
install -m 755 "$2" "$WORK/bin/turn-host"
install -m 755 "$3" "$WORK/bin/node"

"$WORK/bin/topics-server-rs" --program > "$WORK/program.json"
for bin in "$WORK"/bin/*; do
  ldd "$bin" | grep -o '/[^ ]*' | xargs -I{} cp -Ln {} "$WORK/lib/"
done
for bin in "$WORK"/bin/*; do
  patchelf --set-interpreter "$ROOT/lib/ld-linux-x86-64.so.2" --force-rpath --set-rpath "$ROOT/lib" "$bin"
done

# The server looks for its broker beside itself first: the script of the checkout, under the node of the bundle.
printf '#!/bin/sh\nexec %s/bin/node %s/app/runtime/bridges/ai-bridge.mjs "$@"\n' "$ROOT" "$ROOT" > "$WORK/bin/topics-ai-bridge"
chmod 755 "$WORK/bin/topics-ai-bridge"

# Of the checkout the server reads the broker and the files beside it: no client, no tests, no Bun side.
(cd "$REPO" && git ls-files -z runtime/bridges runtime/agents/base scripts/claude-hooks package.json) \
  | (cd "$REPO" && tar --null -T - -cf -) | tar -xf - -C "$WORK/app"
tar -C "$WORK" -czf "$OUT" bin lib app program.json
echo "$OUT $(du -h "$OUT" | cut -f1) $(cat "$WORK/program.json")"
