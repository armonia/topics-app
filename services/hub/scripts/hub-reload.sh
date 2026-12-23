#!/bin/sh
# Riavvio di hub-service senza perdite: SIGHUP al supervisore, che passa il posto a un worker nuovo letto dal binario su
# disco. Le risposte in corso finiscono, le connessioni nuove aspettano il tempo del passaggio. Si usa per un binario
# nuovo (dopo averlo messo al suo posto: hub-swap-binary.sh --restart) e per far rileggere stato e credenziali.
#   hub-reload.sh [--state DIR] [--label LABEL_LAUNCHD] [--wait SECONDI]
# Exit: 0 posto passato · 1 non passato (chi c'era è rimasto al lavoro) · 4 non gira un supervisore (binario vecchio o
#   --no-supervise): lì SIGHUP ucciderebbe il servizio, quindi non si manda.
set -u
STATE=${USAGE_HUB_STATE:-${XDG_DATA_HOME:-$HOME/.local/share}/usage-hub/hub-service}; LABEL=${HUB_SERVICE_LABEL:-}; WAIT=150
while [ $# -gt 0 ]; do
  case "$1" in
    --state) STATE=${2:-}; shift 2 ;; --label) LABEL=${2:-}; shift 2 ;; --wait) WAIT=${2:-}; shift 2 ;;
    *) echo "hub-reload: opzione sconosciuta: $1" >&2; exit 2 ;;
  esac
done
F="$STATE/hub-service.workers.json"
field() { python3 -I -c '
import json, sys
try: v = json.load(open(sys.argv[1]))
except Exception: sys.exit(0)
for k in sys.argv[2].split("."):
    v = v.get(k) if isinstance(v, dict) else None
print("" if v is None else json.dumps(v) if isinstance(v, bool) else v)' "$F" "$1"; }

SUP=$(field supervisor)
[ -n "$SUP" ] && kill -0 "$SUP" 2>/dev/null || { echo "hub-reload: nessun supervisore vivo in $F" >&2; exit 4; }
# il file può essere di un supervisore di prima e il pid riusato: vale solo se è il processo che il gestore tiene su
if command -v launchctl >/dev/null 2>&1 && [ -n "$LABEL" ]; then
  MAIN=$(launchctl print "gui/$(id -u)/$LABEL" 2>/dev/null | awk '/pid =/{print $3; exit}')
  [ "$MAIN" = "$SUP" ] || { echo "hub-reload: launchd tiene su il pid ${MAIN:-nessuno}, non il supervisore $SUP" >&2; exit 4; }
else
  case "$(ps -o command= -p "$SUP" 2>/dev/null)" in *hub-service*) ;; *) echo "hub-reload: il pid $SUP non è hub-service" >&2; exit 4 ;; esac
fi

end=$(( $(date +%s) + WAIT ))
while :; do
  BEFORE=$(field at)
  kill -HUP "$SUP" || exit 1
  while [ "$(field at)" = "$BEFORE" ] || [ -z "$(field reload.ok)" ]; do
    kill -0 "$SUP" 2>/dev/null || { echo "hub-reload: il supervisore $SUP è uscito" >&2; exit 1; }
    [ "$(date +%s)" -ge "$end" ] && { echo "hub-reload: nessun esito in ${WAIT}s" >&2; exit 1; }
    sleep 0.2
  done
  [ "$(field reload.ok)" = true ] && break
  # «refused» = chi c'è stava scrivendo o rinnovando: è il momento sbagliato, non il binario
  case "$(field reload.error)" in
    refused:*) [ "$(date +%s)" -lt "$end" ] && { sleep 2; continue; } ;;
  esac
  echo "hub-reload: $(field reload.error)" >&2; exit 1
done
NEW=$(field reload.to)
# un worker che muore appena preso il posto non è un riavvio riuscito
sleep 3
[ "$(field worker)" = "$NEW" ] && kill -0 "$NEW" 2>/dev/null || { echo "hub-reload: il worker nuovo ($NEW) è morto subito" >&2; exit 1; }
echo "hub-reload: posto passato da $(field reload.from) a $NEW (generazione $(field generation))"
