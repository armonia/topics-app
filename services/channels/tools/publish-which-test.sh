#!/bin/sh
# Barra del default di publish.sh: senza argomenti risolve alla testa di origin/main dopo un fetch, anche col main locale indietro;
# se il fetch fallisce si ferma e non ripiega sul main locale. Non compila niente: usa --which su un repo minuscolo fatto qui.
# Se il publish.sh del checkout è diverso da quello di origin/main, gira quello di origin/main (un solo rilancio).
# Mutazione: lo stesso script col vecchio default (main locale, niente fetch) deve dare il commit vecchio, altrimenti il rivelatore non vale.
#   publish-which-test.sh [script]   default: il publish.sh accanto
set -eu
SCRIPT=${1:-$(cd "$(dirname "$0")" && pwd)/publish.sh}
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
# Temp files of the script under test land here, so leftovers can be counted.
mkdir "$T/tmp"; export TMPDIR="$T/tmp"
unset PUBLISH_RELAUNCHED PUBLISH_REPO
g() { git -c user.name=t -c user.email=t@t -c init.defaultBranch=main "$@"; }
TOOLS=services/channels/tools
# origin is bare; $T/w is the writer that pushes to it, $T/c the checkout that runs publish.sh
g init -q --bare "$T/o.git"
git clone -q "$T/o.git" "$T/w" 2>/dev/null
mkdir -p "$T/w/$TOOLS"; cp "$SCRIPT" "$T/w/$TOOLS/publish.sh"
g -C "$T/w" add -A; g -C "$T/w" commit -q -m vecchio; g -C "$T/w" push -q origin HEAD:main
OLD=$(git -C "$T/w" rev-parse HEAD)
git clone -q "$T/o.git" "$T/c"
# origin va avanti dopo la copia, con lo stesso publish.sh: il main locale e origin/main della copia restano al commit vecchio
g -C "$T/w" commit -q --allow-empty -m nuovo; g -C "$T/w" push -q origin HEAD:main
NEW=$(git -C "$T/w" rev-parse HEAD)
P="$T/c/$TOOLS/publish.sh"
chmod +x "$P"

got=$("$P" --which) || { echo "ROSSO: --which senza argomenti è uscito non-zero"; exit 1; }
[ "$got" = "$NEW" ] || { echo "ROSSO: senza argomenti risolve a $got, origin/main è $NEW (main locale $OLD)"; exit 1; }
[ "$(git -C "$T/c" rev-parse main)" = "$OLD" ] || { echo "ROSSO: ha spostato il main locale"; exit 1; }

# un commit esplicito non scarica niente: vale anche senza rete
git -C "$T/c" remote set-url origin "$T/non-esiste"
got=$("$P" --which "$OLD") && [ "$got" = "$OLD" ] || { echo "ROSSO: il commit esplicito non risolve a se stesso"; exit 1; }

# fetch fallito: si ferma, niente ripiego sul main locale
if got=$("$P" --which 2>"$T/err"); then echo "ROSSO: fetch fallito ma uscito 0 con $got"; exit 1; fi
[ -z "$got" ] || { echo "ROSSO: fetch fallito ma ha stampato $got"; exit 1; }
grep -q "fetch di origin/main fallito" "$T/err" || { echo "ROSSO: manca il messaggio del fetch fallito"; cat "$T/err"; exit 1; }
git -C "$T/c" remote set-url origin "$T/o.git"

# origin/main porta un publish.sh nuovo: lo stesso script più una riga marcatore stampata con --which
MARK=MARCATORE-DI-ORIGIN
MARKED="$T/marked.sh"
awk -v m="$MARK" '{ print } /^set -eu$/ { print "[ \"${1:-}\" = \"--which\" ] && echo " m }' "$SCRIPT" > "$MARKED"
grep -q "$MARK" "$MARKED" || { echo "ROSSO: il marcatore non è entrato nello script di origin"; exit 1; }
cp "$MARKED" "$T/w/$TOOLS/publish.sh"
g -C "$T/w" commit -q -am "publish.sh nuovo"; g -C "$T/w" push -q origin HEAD:main
NEWER=$(git -C "$T/w" rev-parse HEAD)

# (a) il checkout è indietro: gira la versione di origin/main, con gli stessi argomenti, una volta, senza lasciare file
got=$("$P" --which 2>"$T/err") || { echo "ROSSO: (a) uscito non-zero"; cat "$T/err"; exit 1; }
echo "$got" | grep -qx "$MARK" || { echo "ROSSO: (a) ha girato il publish.sh vecchio del checkout (marcatore assente)"; exit 1; }
[ "$(echo "$got" | tail -n 1)" = "$NEWER" ] || { echo "ROSSO: (a) la copia rilanciata risolve a $(echo "$got" | tail -n 1), origin/main è $NEWER"; exit 1; }
[ "$(grep -c "rilancio la versione di origin/main" "$T/err")" = 1 ] || { echo "ROSSO: (a) attesa una riga di rilancio su stderr"; cat "$T/err"; exit 1; }
[ -z "$(ls -A "$TMPDIR")" ] || { echo "ROSSO: (a) file temporanei rimasti: $(ls -A "$TMPDIR")"; exit 1; }

# (b) niente secondo rilancio: con la variabile già impostata, anche uno script diverso da origin/main gira com'è
got=$(PUBLISH_RELAUNCHED=1 "$P" --which 2>"$T/err") || { echo "ROSSO: (b) uscito non-zero"; cat "$T/err"; exit 1; }
echo "$got" | grep -q "$MARK" && { echo "ROSSO: (b) ha rilanciato una seconda volta"; exit 1; }
[ "$got" = "$NEWER" ] && [ ! -s "$T/err" ] || { echo "ROSSO: (b) atteso $NEWER e stderr vuoto, avuto $got"; cat "$T/err"; exit 1; }

# (c) fetch fallito col checkout indietro: si ferma, niente rilancio dall'origin/main già in memoria
git -C "$T/c" remote set-url origin "$T/non-esiste"
if got=$("$P" --which 2>"$T/err"); then echo "ROSSO: (c) fetch fallito ma uscito 0 con $got"; exit 1; fi
echo "$got" | grep -q "$MARK" && { echo "ROSSO: (c) fetch fallito ma ha rilanciato"; exit 1; }
grep -q "fetch di origin/main fallito" "$T/err" || { echo "ROSSO: (c) manca il messaggio del fetch fallito"; cat "$T/err"; exit 1; }
git -C "$T/c" remote set-url origin "$T/o.git"

# (d) script uguale a origin/main: nessun rilancio, stderr vuoto
cp "$MARKED" "$P"
got=$("$P" --which 2>"$T/err") || { echo "ROSSO: (d) uscito non-zero"; cat "$T/err"; exit 1; }
[ ! -s "$T/err" ] || { echo "ROSSO: (d) script già uguale ma stderr non vuoto: $(cat "$T/err")"; exit 1; }
[ "$(echo "$got" | tail -n 1)" = "$NEWER" ] || { echo "ROSSO: (d) risolve a $got, origin/main è $NEWER"; exit 1; }
cp "$SCRIPT" "$P"

# mutazione: il vecchio default deve cadere sul main locale (rilancio spento, altrimenti girerebbe la copia di origin)
M="$T/c/$TOOLS/publish-mut.sh"
sed -e 's|^  git -C "$REPO" fetch -q origin main .*$|  :|' -e 's|^  REV=origin/main$|  REV=main|' "$P" > "$M"; chmod +x "$M"
cmp -s "$P" "$M" && { echo "ROSSO: la mutazione non ha cambiato niente"; exit 1; }
got=$(PUBLISH_RELAUNCHED=1 "$M" --which)
[ "$got" = "$OLD" ] || { echo "ROSSO: rivelatore cieco, il vecchio default dà $got invece del main locale $OLD"; exit 1; }
echo OK
