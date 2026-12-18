#!/bin/sh
# Barra di publish.sh: con la cartella di lavoro sporca, il binario esce dal commit (senza il segno) e dichiara il commit.
# Mutazione: lo stesso segno compilato dalla cartella di lavoro deve essere visto, altrimenti il rivelatore non vale.
set -eu
REPO=$(cd "$(dirname "$0")/.." && pwd)
TOP=$(git -C "$REPO" rev-parse --show-toplevel); SUB=$(git -C "$REPO" rev-parse --show-prefix)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
git clone -q --local "$TOP" "$T/c"
git -C "$T/c" checkout -q --detach "$(git -C "$REPO" rev-parse HEAD)"
W="$T/c/$SUB"
printf '\n#[used]\nstatic DIRTY_MARK: &str = "JC-DIRTY-MARK-7f3a";\n' >> "$W/src/compat.rs"
export JC_TARGET_DIR=${JC_TARGET_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/jc-publish-target}
export TMPDIR=$T
out=$("$W/tools/publish.sh" --prova "$T/jc" HEAD)
echo "$out"
echo "$out" | grep -qE ": 1 file non committati" || { echo "ROSSO: non dice i file sporchi"; exit 1; }
grep -aq "JC-DIRTY-MARK-7f3a" "$T/jc" && { echo "ROSSO: il segno è nel binario"; exit 1; }
head=$(git -C "$W" rev-parse HEAD | cut -c1-12)
"$T/jc" --version | grep -q "commit $head" || { echo "ROSSO: --version non dice $head"; exit 1; }
git -C "$T/c" worktree list | grep -q jc-publish && { echo "ROSSO: worktree rimasto"; exit 1; }
# mutazione: compilato dalla cartella di lavoro il segno compare
(cd "$W" && CARGO_TARGET_DIR="$JC_TARGET_DIR-mut" cargo build --release --quiet)
grep -aq "JC-DIRTY-MARK-7f3a" "$JC_TARGET_DIR-mut/release/jarvis-channels" || { echo "ROSSO: rivelatore cieco"; exit 1; }
# install dalla cartella di lavoro senza override: rifiutato
(cd "$W" && ./tools/cutover.sh install >/dev/null 2>&1) && { echo "ROSSO: install dalla cartella accettato"; exit 1; }
# SIGINT al solo script: non prosegue fino al cutover (finto cutover che lascia un segno)
S="$T/c/$SUB"; printf '#!/bin/sh\ntouch %s/CUTOVER-RAN\n' "$T" > "$S/tools/cutover.sh"
git -C "$T/c" commit -qam finto
# python avvia lo script con i segnali di default (un job in background di sh ignora SIGINT e falserebbe la prova)
python3 -c 'import subprocess,sys,time,signal;p=subprocess.Popen([sys.argv[1],"HEAD"],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL);time.sleep(1);p.send_signal(signal.SIGINT);p.wait()' "$S/tools/publish.sh"
sleep 3; [ ! -e "$T/CUTOVER-RAN" ] || { echo "ROSSO: SIGINT ignorato, il cutover è partito"; exit 1; }
echo "OK"
