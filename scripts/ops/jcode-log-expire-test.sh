#!/bin/bash
# Barra di jcode-log-expire (scadenza dei log di jcode), su una cartella finta: nessun log vero toccato.
# «Aperto» è un processo vero che tiene il file, come quelli che vede lsof.
#
#   jcode-log-expire-test.sh            i casi, poi le mutazioni (devono far diventare rossa la barra)
#   SRC=<dir> jcode-log-expire-test.sh  prova la copia in <dir> (serve alle mutazioni)
set -u
SRC="${SRC:-$(cd "$(dirname "$0")" && pwd)}"
T=$(mktemp -d "${TMPDIR:-/tmp}/jcode-log-test.XXXXXX")
trap 'xargs kill 2>/dev/null <"$T/pids"; rm -rf "$T"' EXIT
touch "$T/pids"
fails=0
ok() { echo "ok   $*"; }
ko() { echo "FAIL $*"; fails=$((fails + 1)); }

D="$T/logs"; export JCODE_LOG_DIR="$D"; unset JCODE_LOG_DAYS
day() { date -v-"$1"d +%Y-%m-%d; }
OLD=$(day 20); EDGE=$(day 7); GONE=$(day 8); TODAY=$(day 0)
line() { echo "[$1 10:00:00.000] [INFO] $2"; }
age() { touch -t "$(date -v-"$2"d +%Y%m%d%H%M)" "$1"; }   # mtime di N giorni fa
expire() { /usr/bin/python3 "$SRC/jcode-log-expire" "$@" 2>&1; }
# tiene il file aperto in append senza scrivere, finché il test non finisce
hold() { (/usr/bin/python3 -c 'import sys, time
f = open(sys.argv[1], "ab"); time.sleep(120)' "$1" >/dev/null 2>&1 & echo $! >>"$T/pids"); sleep 0.5; }
inode() { stat -f %i "$1" 2>/dev/null; }

fixtures() {
  xargs kill 2>/dev/null <"$T/pids"; : >"$T/pids"
  rm -rf "$D"; mkdir -p "$D/memory"
  { line "$OLD" a; line "$GONE" b; echo "  seguito della riga b"; } >"$D/jcode-$OLD.log"; age "$D/jcode-$OLD.log" 8
  # file del primo giorno di un processo lungo: righe vecchie, poi recenti, con una riga di seguito in mezzo
  { line "$OLD" vecchia; line "$GONE" vecchissima-di-un-giorno; line "$EDGE" al-limite; echo "  seguito del limite"; line "$TODAY" di-oggi; } >"$D/jcode-$GONE.log"
  { line "$TODAY" uno; line "$TODAY" due; } >"$D/jcode-$TODAY.log"
  { line "$OLD" tutta-vecchia; } >"$D/jcode-desktop-$OLD.log"
  for f in "memory-events-$OLD.jsonl" "memory/server-runtime-memory-$OLD.jsonl" "memory/client-runtime-memory-$OLD.jsonl"; do
    echo '{}' >"$D/$f"; age "$D/$f" 20
  done
  echo '{}' >"$D/memory/server-runtime-memory-$TODAY.jsonl"
  line "$OLD" altrui >"$D/sigterm-decoy.log"; age "$D/sigterm-decoy.log" 20
}

fixtures; hold "$D/jcode-desktop-$OLD.log"; hold "$D/memory-events-$OLD.jsonl"
i1=$(inode "$D/jcode-$GONE.log"); i2=$(inode "$D/jcode-desktop-$OLD.log"); today_sum=$(shasum <"$D/jcode-$TODAY.log")
before=$(find "$D" -type f | sort | xargs shasum)
out=$(expire --dry-run); rc=$?
[ "$rc" = 0 ] && [ "$before" = "$(find "$D" -type f | sort | xargs shasum)" ] && grep -q '^\[prova\] ' <<<"$out" && ok "--dry-run: dice e non tocca" || ko "--dry-run: rc=$rc $out"
out=$(expire); rc=$?
[ "$rc" = 0 ] && ok "esce 0" || ko "esce $rc: $out"
[ ! -e "$D/jcode-$OLD.log" ] && ok "file tutto vecchio e chiuso: cancellato" || ko "file vecchio e chiuso ancora lì: $out"
[ "$(cat "$D/jcode-$GONE.log")" = "$(line "$EDGE" al-limite; echo "  seguito del limite"; line "$TODAY" di-oggi)" ] &&
  ok "righe oltre 7 giorni tolte, dal 7° giorno a oggi restano" || ko "contenuto: $(cat "$D/jcode-$GONE.log" 2>/dev/null)"
[ "$(inode "$D/jcode-$GONE.log")" = "$i1" ] && ok "stesso inode dopo il taglio" || ko "inode cambiato"
[ "$(shasum <"$D/jcode-$TODAY.log")" = "$today_sum" ] && ok "il log di oggi non si tocca" || ko "log di oggi cambiato"
[ -f "$D/jcode-desktop-$OLD.log" ] && [ ! -s "$D/jcode-desktop-$OLD.log" ] && [ "$(inode "$D/jcode-desktop-$OLD.log")" = "$i2" ] &&
  ok "file tutto vecchio ma aperto: svuotato, non cancellato" || ko "file vecchio aperto: $(ls -li "$D")"
[ ! -e "$D/memory/server-runtime-memory-$OLD.jsonl" ] && [ ! -e "$D/memory/client-runtime-memory-$OLD.jsonl" ] && ok "diagnostiche vecchie: cancellate" || ko "diagnostiche vecchie ancora lì"
[ -f "$D/memory-events-$OLD.jsonl" ] && ok "diagnostica vecchia ma aperta: resta" || ko "diagnostica aperta cancellata"
[ -f "$D/memory/server-runtime-memory-$TODAY.jsonl" ] && [ -f "$D/sigterm-decoy.log" ] && ok "diagnostica di oggi e log di altri: non si toccano" || ko "toccato ciò che non doveva"
out=$(expire); [ "$(grep -c . <<<"$out")" = 1 ] && grep -q "liberati 0.0 MB" <<<"$out" && ok "secondo giro: niente da fare" || ko "secondo giro: $out"

# un processo che scrive mentre si taglia, in append come jcode: ogni sua riga deve esserci, prima e dopo
fixtures
f="$D/jcode-$OLD.log"; /usr/bin/python3 -c 'import sys
open(sys.argv[1], "w").write(("[" + sys.argv[2] + " 09:00:00.000] [INFO] " + "x" * 200 + "\n") * 100000)
open(sys.argv[1], "a").write("[" + sys.argv[3] + " 09:00:00.000] [INFO] prima-recente\n")' "$f" "$OLD" "$TODAY"
(/usr/bin/python3 -c 'import sys, time, os
f = open(sys.argv[1], "ab", buffering=0); n = 0
while not os.path.exists(sys.argv[3]):
    n += 1; f.write(("[%s 11:00:00.000] [INFO] viva %d\n" % (sys.argv[2], n)).encode()); time.sleep(0.02)
open(sys.argv[3] + ".count", "w").write(str(n))' "$f" "$TODAY" "$T/stop" >/dev/null 2>&1 & echo $! >>"$T/pids"); sleep 0.5
rm -f "$T/stop" "$T/stop.count"; out=$(expire); sleep 0.3; : >"$T/stop"; for _ in $(seq 50); do [ -s "$T/stop.count" ] && break; sleep 0.1; done
written=$(cat "$T/stop.count" 2>/dev/null); got=$(/usr/bin/grep -c ' viva ' "$f")
[ -n "$written" ] && [ "$got" = "$written" ] && ! /usr/bin/grep -q "^\[$OLD" "$f" &&
  [ "$(tr -d '\000' <"$f" | wc -c)" = "$(wc -c <"$f")" ] &&
  ok "taglio con chi scrive: $got righe su $written, nessuna vecchia" || ko "chi scrive: $got righe su ${written:-?}: $out"

# la riga che arriva proprio mentre si copia (forzata: la scrive la prima pwrite) non si perde
fixtures; f="$D/jcode-$GONE.log"
out=$(/usr/bin/python3 - "$SRC/jcode-log-expire" "$f" "$TODAY" <<'PY' 2>&1
import os, sys
from importlib.machinery import SourceFileLoader
m = SourceFileLoader("expire", sys.argv[1]).load_module()
path, today, real, done = sys.argv[2], sys.argv[3], os.pwrite, []
def pwrite(fd, data, off):
    if not done:
        done.append(1)
        with open(path, "ab") as f:
            f.write(f"[{today} 12:00:00.000] [INFO] arrivata-in-volo\n".encode())
    return real(fd, data, off)
m.os.pwrite = pwrite
m.drop_head(path, m.first_recent_offset(path, today.encode())[0])
print(open(path).read())
PY
)
grep -q arrivata-in-volo <<<"$out" && grep -q di-oggi <<<"$out" && ! grep -q al-limite <<<"$out" && ok "riga arrivata durante la copia: resta" || ko "riga in volo: $out"

# ciò che arriva fra la scansione e il troncamento (mentre risponde lsof), e una pwrite che scrive a metà
fixtures
out=$(/usr/bin/python3 - "$SRC/jcode-log-expire" "$D" "$OLD" "$TODAY" <<'PY' 2>&1
import os, sys
from importlib.machinery import SourceFileLoader
m = SourceFileLoader("expire", sys.argv[1]).load_module()
logs, old, today = sys.argv[2], sys.argv[3], sys.argv[4]
def late(answer):
    def is_open(path):
        with open(path, "ab") as f:
            f.write(f"[{today} 12:00:00.000] [INFO] arrivata-dopo-la-scansione\n".encode())
        return answer
    return is_open
for name, answer in (("aperto", True), ("chiuso", False)):
    path = os.path.join(logs, name)
    with open(path, "w") as f:
        f.write(f"[{old} 10:00:00.000] [INFO] vecchia\n")
    m.is_open = late(answer)
    m.expire_daily_log(path, today.encode(), 0, False)
    kept = os.path.exists(path) and "arrivata-dopo-la-scansione" in open(path).read()
    print(f"{name}:{'resta' if kept else 'persa'}")
recent = "".join(f"[{today} 10:00:00.000] [INFO] r{i}\n" for i in range(100))
path = os.path.join(logs, "meta")
with open(path, "w") as f:
    f.write("".join(f"[{old} 10:00:00.000] [INFO] v{i}\n" for i in range(100)) + recent)
real, done = os.pwrite, []
def half(fd, data, off):
    if not done:
        done.append(1)
        data = data[: len(data) // 2]
    return real(fd, data, off)
m.os.pwrite, m.CHUNK = half, 1024
m.drop_head(path, m.first_recent_offset(path, today.encode())[0])
print("meta:" + ("intere" if open(path).read() == recent else "rovinate"))
PY
)
grep -qx 'aperto:resta' <<<"$out" && ok "file vecchio aperto: ciò che arriva dopo la scansione resta" || ko "aperto, riga in ritardo: $out"
grep -qx 'chiuso:resta' <<<"$out" && ok "file vecchio chiuso ma scritto nel frattempo: non si cancella" || ko "chiuso, riga in ritardo: $out"
grep -qx 'meta:intere' <<<"$out" && ok "pwrite a metà: nessuna riga recente persa" || ko "pwrite parziale: $out"

if [ -z "${MUTANT:-}" ]; then
  mutant() {   # $1 nome, $2 espressione sed che toglie il controllo
    local m="$T/mut-$1"; mkdir -p "$m"; cp "$SRC/jcode-log-expire" "$m/"
    sed -i '' "$2" "$m/jcode-log-expire"
    if cmp -s "$SRC/jcode-log-expire" "$m/jcode-log-expire"; then ko "mutazione $1: il punto non c'è più nel sorgente"; return; fi
    if MUTANT=1 SRC="$m" bash "$0" >/dev/null 2>&1; then ko "mutazione $1: la barra resta verde"; else ok "mutazione $1: la barra diventa rossa"; fi
  }
  mutant file-intero-invece-delle-righe 's/^        drop_head(path, offset)$/        os.remove(path)/'
  mutant aperto-trattato-da-chiuso 's/^    return bool(r.stdout.strip())$/    return False/'
  mutant senza-ricontrollo-in-coda 's/^            end = os.fstat(fd).st_size$/            end = end if dst else os.fstat(fd).st_size/; s/^        src, dst = offset, 0$/        src, dst, end = offset, 0, 0/'
  mutant soglia-di-un-giorno-sbagliata 's/if m.group(1) >= cutoff:/if m.group(1) > cutoff:/'
  mutant scrittura-parziale-saltata 's/^                src += w$/                src += len(chunk)/'
  mutant svuota-anche-il-non-letto 's/drop_head(path, scanned)$/os.truncate(path, 0)/'
  mutant cancella-senza-ricontrollare 's/if os.path.getsize(path) != scanned:/if False:/'
  mutant dry-run-che-scrive 's/^    dry_run = bool(args)$/    dry_run = False/'
fi

[ "$fails" = 0 ] && { echo "VERDE"; exit 0; }
echo "ROSSO: $fails"; exit 1
