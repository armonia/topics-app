#!/bin/bash
# usage: run.sh <empty work dir>   (from inside the topics-app repository)
# Needs: cargo + clippy 1.100.1, cargo-machete 0.10.1, node (npx), bun, python >= 3.11,
# and the Tauri Linux packages (libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev
# librsvg2-dev libasound2-dev libxdo-dev libssl-dev cmake).
set -u
COMMIT=d7f28e5863ec982e3693d1f92088b7d274955a31
HERE=$(cd "$(dirname "$0")" && pwd)
# The branch it was measured on is gone from origin; the commit is still fetchable by id.
git cat-file -e $COMMIT^{commit} 2>/dev/null || git fetch --quiet --shallow-since=2026-12-01 origin $COMMIT
git worktree add --quiet "$1/rn" $COMMIT
cp "$HERE"/*.py "$HERE"/clippy.sh "$1"/; cd "$1"; mkdir -p out prod
python3 prep.py rn prod > out/0-prep.txt
(cd prod && npx -y jscpd@5.4.3 --format rust --min-lines 5 --min-tokens 50 --reporters json --silent --output ../jscpd . >/dev/null)
bash clippy.sh
python3 agg.py > out/2-clippy.txt; grep -v ' 0$' clippy/status.txt >> out/2-clippy.txt
(cd rn && cargo machete . ) > machete.txt 2>&1; cp machete.txt out/3-machete.txt
python3 pubs.py > out/3-pub.txt
git -C rn grep -nE '#!?\[(cfg_attr\([^]]*)?allow\([^]]*dead_code' -- '*.rs' | wc -l > out/3-allow-dead-code.txt
python3 groups.py > out/4-clones.txt
python3 hot.py > out/5-hot.txt
python3 load.py > out/6-load.txt; python3 clock.py > out/6-clock.txt
python3 extra.py > out/9-counts.txt
python3 safety.py > out/7-safety.txt
python3 locks.py > out/8-locks.txt
python3 machete_verify.py > out/3-machete-verified.txt
