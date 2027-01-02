#!/usr/bin/env bash
# The name of the compiled test server: same name, same program.
#
#   ci-test-server-key.sh                    prints the key of this checkout
#   ci-test-server-key.sh --check <file.d>…  red when cargo read a file the key does not hash
#
# The key hashes every tracked file under INPUTS, the toolchain and the machine. A file compiled
# in from anywhere else (`include_str!`, a build script) would let CI test an OLD server, green:
# so each build compares what cargo says it read (its dep-info files) with INPUTS.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

INPUTS=(server-rs native runtime shared scripts/claude-hooks .cargo .github/actions/build-test-server scripts/ci-test-server-key.sh)

if [ "${1:-}" = "--check" ]; then
  shift
  root="$(pwd -P)"
  missed="$(
    # One line per target, `target: file file…`, with the spaces of a path escaped.
    sed -E 's/^[^:]*:( |$)//; s/\\ /\x01/g' "$@" | tr ' ' '\n' | tr '\001' ' ' | sort -u |
      while IFS= read -r file; do
        case "$file" in "$root"/*) file="${file#"$root"/}" ;; /*|'') continue ;; esac
        case "$file" in ../*|*/../*) file="$(cd "$(dirname "$file")" && pwd -P)/$(basename "$file")"; file="${file#"$root"/}" ;; esac
        known=""
        for input in "${INPUTS[@]}"; do case "$file" in "$input"|"$input"/*) known=1 ;; esac; done
        [ -n "$known" ] || printf '  %s\n' "$file"
      done
  )"
  if [ -n "$missed" ]; then
    printf 'The test server is compiled from files its key does not hash:\n%s\nAdd their folder to INPUTS in scripts/ci-test-server-key.sh.\n' "$missed" >&2
    exit 1
  fi
  exit 0
fi

files="$(git ls-files -s -- "${INPUTS[@]}")"
[ -n "$files" ] || { echo "No tracked file to name the test server from." >&2; exit 1; }
toolchain="$(rustc -V)"
sha() { if command -v sha256sum >/dev/null; then sha256sum; else shasum -a 256; fi; }
{
  printf '%s\n' "$files" "$toolchain"
  uname -sm
  echo "${ImageOS:-}"
} | sha | cut -c1-40 | sed 's/^/test-server-bin-v1-/'
