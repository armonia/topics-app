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
#   condivisa in pressione (manifest di 2 giorni fa, orologio avanti di 7 ore): la pulizia «senza scritture da 6 ore»
#                   non la tocca col file di vita fresco, la toglie senza
# Esce 1 se una copia viva compare fra quelle da togliere o una morta no. Gira su Linux (GNU find, df e date): CI e nodo.
set -u
G=${G:-$(dirname "$0")/node-disk-guard.sh}
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT; fail=0
export NODE_DISK_ROOT_HOME=$t/no-root  # never the real /root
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
# Under the threshold the copies go by their last write: the clock moves 7 hours, the alive file stays fresh.
mk repo_def456 "$old"; echo "mac 105 1" > "$off/w/.vivi/repo_def456"
mk repo_def789 "$old"
out=$(NODE_DISK_OFFLOAD=$off NODE_DISK_DRY=1 NODE_DISK_FREE_PCT=10 NODE_DISK_NOW=$(( $(date +%s) + 7 * 3600 )) NODE_DISK_STATE=$t/s.json bash "$G" 2>&1)
if listed repo_def456; then echo "FAIL copia viva repo_def456 tolta in pressione"; fail=1; else echo "ok   copia viva repo_def456: resta anche in pressione"; fi
if listed repo_def789; then echo "ok   copia ferma repo_def789: da togliere in pressione"; else echo "FAIL copia ferma repo_def789 non vista in pressione"; fail=1; fi
[ $fail = 0 ] || printf '%s\n' "$out" | grep -E 'offload' | head -20
exit $fail
