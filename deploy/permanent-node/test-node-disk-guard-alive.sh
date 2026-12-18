#!/bin/bash
# Prova del guardiano sulle copie offload con un giro vivo (10/12). offload-hetzner (Mac) scrive per ogni giro un file di
# vita w/.vivi/<copia> e lo tocca ogni 2 minuti: una copia con quel file fresco e' in uso anche se la cartella ha una data
# vecchia (rsync -a rimette alla cartella la data del Mac, un giro puo' non scriverci per ore). Il guardiano guardava solo
# la data della cartella, e poteva togliere la copia sotto un giro vivo.
# Casi, nella cartella finta NODE_DISK_OFFLOAD (mai /srv/offload), a secco (NODE_DISK_DRY=1) e sotto soglia (10% finto,
# cosi' gira anche la pulizia «ferme da 1 giorno»):
#   privata viva    (file di vita fresco, cartella di 2 giorni fa)       -> non si tocca
#   condivisa viva  (file di vita fresco, manifest di 10 giorni fa)      -> non si tocca
#   privata morta   (file di vita di 2 giorni fa, cartella uguale)       -> da togliere: il guardiano la vede ancora
#   privata vecchia (senza file di vita, cartella di 2 giorni fa)        -> da togliere, come prima
# Esce 1 se una copia viva compare fra quelle da togliere o una morta no. Gira su Linux (GNU find, df e date): CI e nodo.
set -u
G=${G:-$(dirname "$0")/node-disk-guard.sh}
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT; fail=0
off=$t/offload; mkdir -p "$off/w/.vivi"
old=$(date -d '-2 days' +%Y%m%d%H%M); older=$(date -d '-10 days' +%Y%m%d%H%M)
mk() {  # nome data
  mkdir -p "$off/w/$1/sub"; echo x > "$off/w/$1/sub/f"; echo f > "$off/w/$1/.offload-manifest"
  touch -t "$2" "$off/w/$1/sub/f" "$off/w/$1/sub" "$off/w/$1/.offload-manifest" "$off/w/$1"
}
mk repo_abc123_r101-1796870000-aa01 "$old";   echo "mac 101 1" > "$off/w/.vivi/repo_abc123_r101-1796870000-aa01"
mk repo_abc123 "$older";                      echo "mac 102 1" > "$off/w/.vivi/repo_abc123"
mk repo_abc123_r103-1796870000-bb02 "$old";   echo "mac 103 1" > "$off/w/.vivi/repo_abc123_r103-1796870000-bb02"
touch -t "$old" "$off/w/.vivi/repo_abc123_r103-1796870000-bb02"
mk repo_abc123_r104 "$old"
out=$(NODE_DISK_OFFLOAD=$off NODE_DISK_DRY=1 NODE_DISK_FREE_PCT=10 NODE_DISK_STATE=$t/s.json bash "$G" 2>&1)
listed() { printf '%s\n' "$out" | grep -qE "^toglierei offload-[a-z]+ [0-9]+M $off/w/$1\$"; }
for c in repo_abc123_r101-1796870000-aa01 repo_abc123; do
  if listed "$c"; then echo "FAIL copia viva $c fra quelle da togliere"; fail=1; else echo "ok   copia viva $c: resta"; fi
done
for c in repo_abc123_r103-1796870000-bb02 repo_abc123_r104; do
  if listed "$c"; then echo "ok   copia morta $c: da togliere"; else echo "FAIL copia morta $c non vista"; fail=1; fi
done
[ $fail = 0 ] || printf '%s\n' "$out" | grep -E 'offload' | head -20
exit $fail
