#!/bin/sh
# Mette in servizio un COMMIT dei canali, mai la cartella di lavoro.
#   publish.sh [commit]                  default: la testa di main; compila in un worktree temporaneo e lancia `cutover.sh install`
#   publish.sh --prova DEST [commit]     compila e copia il binario in DEST, senza toccare il servizio
# Le modifiche non committate della cartella restano dove sono (non si toccano, non si scartano): si dice solo quante ne restano fuori.
set -eu
REPO=$(cd "$(dirname "$0")/.." && pwd)
PROVA=
if [ "${1:-}" = "--prova" ]; then PROVA=${2:?destinazione}; shift 2; fi
REV=${1:-main}
command -v cargo >/dev/null 2>&1 || { echo "cargo non è nel PATH: niente cambiato" >&2; exit 1; }
SHA=$(git -C "$REPO" rev-parse --verify "$REV^{commit}")
SUB=$(git -C "$REPO" rev-parse --show-prefix)
DIRTY=$(git -C "$REPO" status --porcelain -- . | wc -l | tr -d ' ')
# un solo publish alla volta: condividono cartella di build e binario nuovo
LOCK=${TMPDIR:-/tmp}/jc-publish.lock
# il lucchetto porta il pid: se chi lo teneva è morto (SIGKILL, riavvio) si toglie da solo
if ! mkdir "$LOCK" 2>/dev/null; then
  if kill -0 "$(cat "$LOCK/pid" 2>/dev/null)" 2>/dev/null; then
    echo "un altro publish è in corso ($LOCK): niente cambiato" >&2; exit 1
  fi
  rm -rf "$LOCK"; mkdir "$LOCK" || { echo "lucchetto $LOCK non acquisibile" >&2; exit 1; }
fi
echo $$ > "$LOCK/pid"
WT=$(mktemp -d "${TMPDIR:-/tmp}/jc-publish.XXXXXX")
pulisci() {
  git -C "$REPO" worktree remove --force "$WT/src" >/dev/null 2>&1 || true
  rm -rf "$WT"; git -C "$REPO" worktree prune; rm -rf "$LOCK"
}
trap pulisci EXIT
trap 'exit 130' INT TERM HUP
git -C "$REPO" worktree add --detach "$WT/src" "$SHA" >/dev/null
echo "commit $(echo "$SHA" | cut -c1-10): $DIRTY file non committati nella cartella di lavoro, lasciati fuori"
# cache di compilazione condivisa: la prima volta è lenta, poi incrementale (il contenuto viene dal commit, non dal disco di lavoro)
export CARGO_TARGET_DIR=${JC_TARGET_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/jc-publish-target}
(cd "$WT/src/$SUB" && JC_COMMIT=$(echo "$SHA" | cut -c1-12) cargo build --release --quiet)
BUILT="$CARGO_TARGET_DIR/release/jarvis-channels"
if [ -n "$PROVA" ]; then
  cp "$BUILT" "$PROVA"
  echo "binario di prova: $PROVA"
else
  JC_NEW=$BUILT "$WT/src/${SUB}tools/cutover.sh" install
fi
