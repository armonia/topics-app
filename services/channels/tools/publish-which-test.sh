#!/bin/sh
# Barra del default di publish.sh: senza argomenti risolve alla testa di origin/main dopo un fetch, anche col main locale indietro;
# se il fetch fallisce si ferma e non ripiega sul main locale. Non compila niente: usa --which su un repo minuscolo fatto qui.
# Mutazione: lo stesso script col vecchio default (main locale, niente fetch) deve dare il commit vecchio, altrimenti il rivelatore non vale.
#   publish-which-test.sh [script]   default: il publish.sh accanto
set -eu
SCRIPT=${1:-$(cd "$(dirname "$0")" && pwd)/publish.sh}
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
g() { git -c user.name=t -c user.email=t@t -c init.defaultBranch=main "$@"; }
g init -q "$T/o"
g -C "$T/o" commit -q --allow-empty -m vecchio
OLD=$(git -C "$T/o" rev-parse HEAD)
git clone -q "$T/o" "$T/c"
# origin va avanti dopo la copia: il main locale e origin/main della copia restano al commit vecchio
g -C "$T/o" commit -q --allow-empty -m nuovo
NEW=$(git -C "$T/o" rev-parse HEAD)
mkdir -p "$T/c/services/channels/tools"
P="$T/c/services/channels/tools/publish.sh"
cp "$SCRIPT" "$P"; chmod +x "$P"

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

# mutazione: il vecchio default deve cadere sul main locale
git -C "$T/c" remote set-url origin "$T/o"
M="$T/c/services/channels/tools/publish-mut.sh"
sed -e 's|^  git -C "$REPO" fetch -q origin main .*$|  :|' -e 's|^  REV=origin/main$|  REV=main|' "$P" > "$M"; chmod +x "$M"
cmp -s "$P" "$M" && { echo "ROSSO: la mutazione non ha cambiato niente"; exit 1; }
got=$("$M" --which)
[ "$got" = "$OLD" ] || { echo "ROSSO: rivelatore cieco, il vecchio default dà $got invece del main locale $OLD"; exit 1; }
echo OK
