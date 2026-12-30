#!/usr/bin/env bash
# The debug symbols of a shipped Rust program, set aside from it: a profile of the
# running server then has function names, and the program people download does not grow.
# CI runs it on the build it uploads (.github/workflows/server-rs.yml).
#
# Usage: ci-server-symbols.sh <binary> <outdir>
#   macOS  copies <binary>.dSYM (packed split-debuginfo) to <outdir>/<name>.dSYM
#   Linux  moves the debug info of <binary> to <outdir>/<name>.debug and strips <binary>
# Exit: 0 symbols written and they belong to this binary · 1 anything else. A wrong
# symbol file makes `atos` and `addr2line` answer wrong names with no error.
set -euo pipefail

binary="${1:?usage: ci-server-symbols.sh <binary> <outdir>}"
out="${2:?usage: ci-server-symbols.sh <binary> <outdir>}"
name=$(basename "$binary")

fail() {
  echo "ci-server-symbols: $*" >&2
  exit 1
}

[ -f "$binary" ] || fail "no binary at $binary"
mkdir -p "$out"

uuids() { dwarfdump --uuid "$1" | awk '$1 == "UUID:" { print $2, $3 }' | sort; }
build_id() { readelf -n "$1" 2>/dev/null | awk '/Build ID:/ { print $3 }'; }

case "$(uname -s)" in
  Darwin)
    symbols="$out/$name.dSYM"
    [ -d "$binary.dSYM" ] || fail "no $binary.dSYM: built without split-debuginfo=packed?"
    rm -rf "$symbols"
    # In `target` the dSYM is a link into deps/: follow it.
    cp -RL "$binary.dSYM" "$symbols"
    of_binary=$(uuids "$binary")
    of_symbols=$(uuids "$symbols")
    dwarf=("$symbols"/Contents/Resources/DWARF/*)
    ;;
  Linux)
    symbols="$out/$name.debug"
    readelf -S "$binary" | grep -q '\.debug_line' ||
      fail "$binary has no line tables: built stripped, or without debug=line-tables-only?"
    objcopy --only-keep-debug "$binary" "$symbols"
    strip --strip-all "$binary"
    objcopy --add-gnu-debuglink="$symbols" "$binary"
    of_binary=$(build_id "$binary")
    of_symbols=$(build_id "$symbols")
    dwarf=("$symbols")
    ;;
  *) fail "no symbols on $(uname -s)" ;;
esac

[ -n "$of_binary" ] || fail "$binary has no build identifier"
[ "$of_binary" = "$of_symbols" ] ||
  fail "the symbols are of another build: binary [$of_binary], symbols [$of_symbols]"

# The repository is public and so are its artifacts: only the folders of the CI runner.
# A path opens its string: `src/home/mod.rs` is a source file, not a home folder.
# `|| true` on each grep alone: a `tr` that fails must fail the step, not pass the check.
homes=$(cat "${dwarf[@]}" | LC_ALL=C tr '\0' '\n' |
  { LC_ALL=C grep -aoE '^/(Users|home)/[^/]+' || true; } | sort -u |
  { grep -vxE '/(Users|home)/runner' || true; })
[ -z "$homes" ] || fail "the symbols name the folder of a person: $homes"

echo "symbols of $name: $of_binary"
echo "binary $(wc -c < "$binary" | tr -d ' ') bytes, symbols $(du -sk "$symbols" | cut -f1) KB"
