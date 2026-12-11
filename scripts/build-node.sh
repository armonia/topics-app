#!/bin/bash
# Prints the path of a node that satisfies client/package.json engines.node, for the client
# build (vite). The build must not depend on the PATH of whoever calls it: launchd or another
# session can put an old /usr/local/bin/node first, and vite 7 on Node 18 dies mid-build with
# `crypto.hash is not a function` (release bf2346420f, 11/12).
#
# Usage: build-node.sh [app_dir]   (BUN=<bun> optional, used for the semver check)
# Exit 0 + path on stdout; exit 1 + a one-line reason on stdout when no node fits.
# TOPICS_NODE_DIRS overrides the extra directories searched after PATH (tests).
app_dir="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
bun="${BUN:-$(command -v bun)}"
range=$("$bun" -e 'try{const p=require(process.argv[1]);console.log(p.engines?.node||"")}catch{}' "$app_dir/client/package.json" 2>/dev/null)
[ -n "$range" ] || { echo "engines.node mancante in $app_dir/client/package.json"; exit 1; }

extra="${TOPICS_NODE_DIRS-/opt/homebrew/bin /usr/local/bin $HOME/.volta/bin $(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -rV | tr '\n' ' ')}"
seen=""; found=""
IFS=: read -ra path_dirs <<<"$PATH"
for dir in "${path_dirs[@]}" $extra; do
  n="$dir/node"
  [ -x "$n" ] || continue
  case " $seen " in *" $n "*) continue;; esac
  seen="$seen $n"
  v=$("$n" --version 2>/dev/null | tr -d '[:space:]')
  found="${found:+$found, }${v:-?} in $dir"
  if [ -n "$v" ] && "$bun" -e 'process.exit(Bun.semver.satisfies(process.argv[1].replace(/^v/,""),process.argv[2])?0:1)' "$v" "$range" 2>/dev/null; then
    echo "$n"; exit 0
  fi
done
echo "serve node $range per la build del client, trovato: ${found:-nessun node}"
exit 1
