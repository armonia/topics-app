#!/bin/bash
# Prints a Node that satisfies engines.node of package.json (the one source of the
# minimum, kept in line with Vite's own), or exits 1 with a message BEFORE anything
# is installed or built.
#
# Why: release.sh runs from login shells (`sh -lc`, as jc cron does), where the
# first `node` on PATH was /usr/local/bin/node v18 and Vite 7 died with
# `crypto.hash is not a function` (release 11/12 13:07). No Node is downloaded.
#
# Order: the node on PATH, then known places. The first that fits wins.
app_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
range="$(sed -n 's/^ *"node": *"\(.*\)".*/\1/p' "$app_dir/package.json" | head -1)"
[ -n "$range" ] || { echo "[pinned-node] engines.node missing in package.json" >&2; exit 1; }

# fits <version>: true if it matches one alternative of the range (">=A.B [<C]" joined by ||).
fits() {
  local major minor alt lo hi min_major min_minor
  major="${1%%.*}"; minor="${1#*.}"; minor="${minor%%.*}"
  while IFS= read -r alt; do
    lo="$(echo "$alt" | sed -n 's/.*>=\([0-9.]*\).*/\1/p')"
    hi="$(echo "$alt" | sed -n 's/.*<\([0-9]*\).*/\1/p')"
    [ -n "$lo" ] || continue
    min_major="${lo%%.*}"; min_minor="${lo#*.}"; [ "$min_minor" = "$lo" ] && min_minor=0
    if [ "$major" -gt "$min_major" ] || { [ "$major" -eq "$min_major" ] && [ "$minor" -ge "$min_minor" ]; }; then
      if [ -z "$hi" ] || [ "$major" -lt "$hi" ]; then return 0; fi
    fi
  done < <(echo "$range" | sed 's/||/\n/g')
  return 1
}

candidates=()
p="$(command -v node)"; [ -n "$p" ] && candidates+=("$p")
# PINNED_NODE_KNOWN (set, even empty) replaces the fixed list: the tests use it to stay off the real machine.
for k in ${PINNED_NODE_KNOWN-/opt/homebrew/bin/node /usr/local/bin/node}; do candidates+=("$k"); done
for d in "$HOME"/.nvm/versions/node/*/bin "$HOME"/.local/share/fnm/node-versions/*/installation/bin "$HOME"/.volta/bin; do
  candidates+=("$d/node")
done

found=""
for c in "${candidates[@]}"; do
  [ -x "$c" ] || continue
  v="$("$c" --version 2>/dev/null | tr -d 'v[:space:]')"
  [ -n "$v" ] || continue
  if fits "$v"; then echo "$c"; exit 0; fi
  found="$found $c(v$v)"
done
echo "[pinned-node] no Node >= $range: found${found:- none}" >&2
exit 1
