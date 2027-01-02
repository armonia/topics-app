#!/usr/bin/env bash
# ci-server-symbols.sh on the real tools of the system, with the release profile the
# Rust server ships with: macOS through the ops workflow, Linux by hand.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
case "$(uname -s)" in
  Darwin) split=(CARGO_PROFILE_RELEASE_SPLIT_DEBUGINFO=packed CARGO_PROFILE_RELEASE_STRIP=true) ;;
  *) split=(CARGO_PROFILE_RELEASE_STRIP=false) ;;
esac

mkdir -p "$work/probe/src"
cd "$work/probe"
cat > Cargo.toml <<'EOF'
[package]
name = "probe"
version = "0.1.0"
edition = "2021"

[profile.release]
strip = true
EOF
cat > src/main.rs <<'EOF'
// A source path with `home/` in it is not a home folder.
mod home;

#[inline(never)]
fn a_function_worth_naming(n: u64) -> u64 {
    std::hint::black_box(n * 3)
}

fn main() {
    println!("{}", a_function_worth_naming(home::count()));
}
EOF
mkdir src/home
cat > src/home/mod.rs <<'EOF'
pub fn count() -> u64 {
    std::env::args().count() as u64
}
EOF

# The program as shipped before, then the same sources with symbols.
CARGO_TARGET_DIR="$work/plain" cargo build -q --release
env CARGO_TARGET_DIR="$work/split" CARGO_PROFILE_RELEASE_DEBUG=line-tables-only "${split[@]}" cargo build -q --release
binary="$work/split/release/probe"
# Linux strips the binary in place: this one stays whole for the red case.
cp "$binary" "$work/whole"
bash "$here/ci-server-symbols.sh" "$binary" "$work/symbols"

check() { echo "FAIL: $*" >&2; exit 1; }

before=$(wc -c < "$work/plain/release/probe" | tr -d ' ')
after=$(wc -c < "$binary" | tr -d ' ')
[ "$after" -le $((before + before / 100)) ] || check "the binary grew from $before to $after bytes"
[ "$("$binary")" = 3 ] || check "the binary does not run"

case "$(uname -s)" in
  Darwin)
    dwarf=("$work"/symbols/probe.dSYM/Contents/Resources/DWARF/*)
    address=$(nm "${dwarf[0]}" | awk '/a_function_worth_naming/ && !found { print "0x" $1; found = 1 }')
    named=$(atos -o "${dwarf[0]}" "$address")
    ;;
  *)
    address=$(nm "$work/symbols/probe.debug" | awk '/a_function_worth_naming/ && !found { print "0x" $1; found = 1 }')
    named=$(addr2line -f -e "$work/symbols/probe.debug" "$address")
    ;;
esac
grep -q a_function_worth_naming <<< "$named" || check "the symbols do not name the function: $named"

# Symbols of another build must turn the step red.
sed -i.bak 's/n \* 3/n * 5/' src/main.rs
env CARGO_TARGET_DIR="$work/other" CARGO_PROFILE_RELEASE_DEBUG=line-tables-only "${split[@]}" cargo build -q --release
other="$work/other/release/probe"
case "$(uname -s)" in
  Darwin)
    rm -rf "$binary.dSYM"
    cp -RL "$other.dSYM" "$binary.dSYM"
    if bash "$here/ci-server-symbols.sh" "$binary" "$work/wrong" 2> "$work/said"; then check "the symbols of another build passed"; fi
    ;;
  *)
    # The script writes the symbols itself on Linux: an objcopy that reads another build's.
    mkdir "$work/bin"
    cat > "$work/bin/objcopy" <<EOF
#!/bin/sh
[ "\$1" = --only-keep-debug ] && exec $(command -v objcopy) --only-keep-debug "$other" "\$3"
exec $(command -v objcopy) "\$@"
EOF
    chmod +x "$work/bin/objcopy"
    if PATH="$work/bin:$PATH" bash "$here/ci-server-symbols.sh" "$work/whole" "$work/wrong" 2> "$work/said"; then
      check "the symbols of another build passed"
    fi
    ;;
esac
grep -q "another build" "$work/said" || check "red for another reason: $(cat "$work/said")"

echo "ci-server-symbols: ok ($before -> $after bytes)"
