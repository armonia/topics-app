#!/bin/sh
# Mette in servizio un COMMIT dei canali, mai la cartella di lavoro.
#   publish.sh [commit]                  default: la testa di origin/main, scaricata prima (mai il main locale, che può essere indietro);
#                                        compila in un worktree temporaneo e lancia `cutover.sh install`
#   publish.sh --prova DEST [commit]     compila e copia il binario in DEST, senza toccare il servizio
#   publish.sh --which [commit]          stampa lo SHA che pubblicherebbe ed esce, senza compilare
# Le modifiche non committate della cartella restano dove sono (non si toccano, non si scartano): si dice solo quante ne restano fuori.
set -eu
# A relaunched copy runs from a temp file, so the repo comes from the copy that launched it, not from dirname "$0".
REPO=${PUBLISH_REPO:-$(cd "$(dirname "$0")/.." && pwd)}
# The relaunched copy deletes its own temp file: sh already holds it open and keeps reading from that descriptor,
# so unlinking is safe and nothing is left behind, whatever the exit path (the EXIT trap below belongs to the build).
if [ -n "${PUBLISH_RELAUNCHED:-}" ] && [ "$PUBLISH_RELAUNCHED" = "$0" ]; then rm -f "$0"; fi
PROVA=
WHICH=
# Parsing inside a function shifts the function's own arguments: "$@" stays whole for the relaunch below.
parse_args() {
  if [ "${1:-}" = "--which" ]; then WHICH=1; shift; fi
  if [ "${1:-}" = "--prova" ]; then PROVA=${2:?destinazione}; shift 2; fi
  REV=${1:-}
}
parse_args "$@"
# l'11/12 il default era il main locale, 25 commit indietro: ha pubblicato in silenzio un binario senza la correzione appena unita
if [ -z "$REV" ]; then
  git -C "$REPO" fetch -q origin main || { echo "fetch di origin/main fallito: niente cambiato (per pubblicare senza rete passa il commit)" >&2; exit 1; }
  REV=origin/main
  # A checkout behind origin runs its own old copy of this script, which may still build the wrong commit:
  # if origin/main carries a different publish.sh, run that one instead, once.
  if [ -z "${PUBLISH_RELAUNCHED:-}" ]; then
    SELF_NEW=$(mktemp "${TMPDIR:-/tmp}/jc-publish-self.XXXXXX")
    git -C "$REPO" show "origin/main:./tools/publish.sh" > "$SELF_NEW" 2>/dev/null || {
      rm -f "$SELF_NEW"; echo "publish.sh non c'è su origin/main: niente cambiato" >&2; exit 1
    }
    if cmp -s "$0" "$SELF_NEW"; then
      rm -f "$SELF_NEW"
    else
      echo "publish.sh del checkout è vecchio: rilancio la versione di origin/main" >&2
      export PUBLISH_REPO="$REPO" PUBLISH_RELAUNCHED="$SELF_NEW"
      exec sh "$SELF_NEW" "$@"
    fi
  fi
fi
SHA=$(git -C "$REPO" rev-parse --verify "$REV^{commit}")
if [ -n "$WHICH" ]; then echo "$SHA"; exit 0; fi
command -v cargo >/dev/null 2>&1 || { echo "cargo non è nel PATH: niente cambiato" >&2; exit 1; }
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
