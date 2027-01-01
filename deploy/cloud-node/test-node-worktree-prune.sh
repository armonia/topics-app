#!/bin/bash
# node-worktree-prune on fake repositories and a fake home: what goes to the Trash, what stays, and why.
# Linux only (GNU tools, /proc), and not as root: root opens every folder.
set -u
P=$(realpath "${P:-$(dirname "$0")/node-worktree-prune}"); cd /; t=$(mktemp -d); holder=""; fail=0
trap '[ -n "$holder" ] && kill "$holder" 2>/dev/null; chmod -R u+rwX "$t"; rm -rf "$t"' EXIT
[ "$(id -u)" != 0 ] || { echo "not as root"; exit 2; }
ok() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: «$2», expected «$3»"; fail=1; fi; }
q() { git -c user.name=t -c user.email=t@t -c init.defaultBranch=main "$@" >/dev/null 2>&1; }
main=$t/home/repos/app; root=$t/home/.topics/worktrees/app; trash=$t/home/.local/share/Trash
mkdir -p "$main" "$root"; q -C "$main" init
printf '%s\n' node_modules build media dist target out '.env*' > "$main/.gitignore"; echo 1 > "$main/f"; q -C "$main" add -A; q -C "$main" commit -m one
echo shared > "$main/.env.copy"
wt() { q -C "$main" worktree add -b "$1" "$root/$1"; }
for n in done locked copy deps clone hidden closed env media build-env dirty busy twin; do wt $n; done
q -C "$main" worktree lock --reason topics:locked "$root/locked"
cp "$main/.env.copy" "$root/copy/.env.copy"
mkdir -p "$root/deps/node_modules/pkg/.git" "$root/deps/build"; echo k > "$root/deps/node_modules/pkg/test.pem"; echo o > "$root/deps/build/out.js"
mkdir -p "$root/deps/sub/dist" "$root/deps/out" "$t/shared/pkg"; echo b > "$root/deps/sub/dist/b.js"; echo r > "$root/deps/out/render"
echo kept > "$t/shared/pkg/index.js"; ln -s "$t/shared" "$root/deps/target"; echo mine > "$root/deps/notes"
mkdir "$root/deps/dist"; echo t > "$root/deps/dist/tracked.js"; echo g > "$root/deps/dist/made.js"
q -C "$root/deps" add notes; q -C "$root/deps" add -f dist/tracked.js; q -C "$root/deps" commit -m work
q init "$root/clone/tool"; q -C "$root/clone/tool" commit --allow-empty -m inner; q -C "$root/clone" add tool; q -C "$root/clone" commit -m clone
mkdir -p "$root/hidden/build"; q init "$root/hidden/build/tool"
mkdir "$root/closed/dir"; echo draft > "$root/closed/dir/f"
echo S=1 > "$root/env/.env"; mkdir "$root/media/media"; echo v > "$root/media/media/clip.mp4"
mkdir "$root/build-env/build"; echo S=1 > "$root/build-env/build/.env"
echo 2 > "$root/dirty/f"; mkdir -p "$trash/files/twin"
find "$root" -exec touch -h -d "-9 days" {} +; chmod 000 "$root/closed/dir"
wt fresh
( cd "$root/busy" && exec sleep 300 ) & holder=$!; sleep 1
run() { NODE_WT_OWNER=$(id -un) NODE_WT_HOME=$t/home bash "$P" "$@" 2>&1; }
why() { printf '%s\n' "$out" | sed -n "s#^kept $root/$1 (\(.*\))\$#\1#p"; }

out=$(run --dry-run)
[ -z "${SHOW:-}" ] || printf "%s\n" "$out"
ok "dry: nothing moves" "$(ls "$root" | wc -l)" 14
ok "dry: what would go" "$(printf '%s\n' "$out" | sed -n "s#^would trash .* MB in the Trash, $root/\([^ ]*\) .*#\1#p" | sort | tr '\n' ' ')" "copy deps done locked twin "
ok "a clone committed inside" "$(why clone)" "another repository inside: tool/.git"
ok "a clone in an ignored folder" "$(why hidden)" "another repository inside: build/tool/.git"
case "$(why closed)" in *"could not open directory 'dir/'"*) r=0;; *) r=1;; esac; ok "a folder git cannot open" "$r" 0
ok "an .env of its own" "$(why env)" "ignored file of its own: .env"
ok "an ignored media folder" "$(why media)" "ignored file of its own: media"
ok "an .env inside a build" "$(why build-env)" "ignored file of its own: build/.env"
ok "changes not committed" "$(why dirty)" "not clean:  M f"
ok "a process inside" "$(why busy)" "a process inside"
ok "written today" "$(why fresh)" "written less than 2 days ago"

chmod 500 "$trash/files"; run >/dev/null; chmod 700 "$trash/files"
ok "a Trash that refuses: the folder stays" "$(ls "$root" | wc -l)" 14
ok "a Trash that refuses: the dependencies stay too" "$(ls "$root/deps/node_modules/pkg")" test.pem
ok "a Trash that refuses: no note left" "$(ls "$trash/info" | wc -l)" 0
out=$(run)
ok "what stays" "$(ls "$root" | tr '\n' ' ')" "build-env busy clone closed dirty env fresh hidden media "
d=$trash/files/deps
ok "the work is in the Trash" "$(cat "$d/notes" "$d/build/out.js" "$d/out/render" "$d/dist/tracked.js" "$d/dist/made.js" | tr '\n' ' ')" "mine o r t g "
ok "dependencies and builds are not" "$(ls -d "$d/node_modules" "$d/sub/dist" 2>/dev/null | wc -l)" 0
ok "a link goes, what it points to stays" "$([ -L "$d/target" ] && echo link)$(cat "$t/shared/pkg/index.js")" kept
ok "a name already in the Trash" "$(cat "$trash/files/twin 2/f")" 1
ok "where it came from" "$(sed -n 2p "$trash/info/done.trashinfo")" "Path=$root/done"
ok "a date the disk guard reads" "$(date -d "$(sed -n 's/^DeletionDate=//p' "$trash/info/done.trashinfo")" +%F)" "$(date +%F)"
ok "git no longer lists it, locked ones too" "$(git -C "$main" worktree list | grep -cE '/(done|locked) ')" 0
ok "the branch stays" "$(git -C "$main" branch --list done locked | wc -l)" 2
case "$out" in *"(branch done)"*) r=0;; *) r=1;; esac; ok "the register names the branch" "$r" 0
exit $fail
