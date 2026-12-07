#!/bin/bash
# Idempotent installer: copies harness/agents/*.md and harness/hooks/*.sh into the
# harness folder of the CLI (default ~/.claude, override with --target or CLAUDE_HOME).
#   install.sh --dry-run   show the diff, change nothing; exit 1 if anything would change
#   install.sh             copy what differs (files only in the target are never touched)
#   install.sh --check     verify that every hook command in settings.json points to a file on disk
set -u
SRC="$(cd "$(dirname "$0")" && pwd)"
TARGET="${CLAUDE_HOME:-$HOME/.claude}"; mode=apply
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) mode=dry ;;
    --check) mode=check ;;
    --target) TARGET="$2"; shift ;;
    *) echo "usage: install.sh [--dry-run|--check] [--target DIR]" >&2; exit 64 ;;
  esac
  shift
done

if [ "$mode" = check ]; then
  s="$TARGET/settings.json"; missing=0
  [ -f "$s" ] || { echo "no settings.json in $TARGET"; exit 0; }
  # every token of a hook command that lives under a hooks/ folder is a target
  while IFS= read -r p; do
    [ -e "$p" ] || { echo "MISSING hook target: $p"; missing=1; }
  done < <(jq -r '.. | .command? // empty' "$s" | tr ' ' '\n' | grep -E '/hooks/[^ ]+$' | sort -u)
  [ $missing = 0 ] && echo "all hook targets present"; exit $missing
fi

changed=0
for pair in "agents:*.md" "hooks:*.sh"; do
  dir="${pair%%:*}"; pat="${pair#*:}"
  for f in "$SRC/$dir"/$pat; do
    [ -e "$f" ] || continue
    dest="$TARGET/$dir/$(basename "$f")"
    if [ ! -e "$dest" ]; then
      echo "NEW   $dir/$(basename "$f")"; changed=1
    elif ! cmp -s "$f" "$dest"; then
      echo "DIFF  $dir/$(basename "$f")"; diff -u "$dest" "$f" | sed 1,2d; changed=1
    else continue; fi
    if [ "$mode" = apply ]; then
      mkdir -p "$TARGET/$dir"; cp "$f" "$dest"
      case "$dest" in *.sh) chmod +x "$dest" ;; esac
    fi
  done
done
[ $changed = 0 ] && echo "no differences"
[ "$mode" = dry ] && exit $changed
exit 0
