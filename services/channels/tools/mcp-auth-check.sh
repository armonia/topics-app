#!/bin/sh
# Il server MCP di un gruppo ha il login fatto per i turni murati? Lo chiede a claude -p con la stessa configurazione che
# passa il motore (`engine::mcp_config`: solo type e url, --strict-mcp-config, --setting-sources ""), e legge lo stato del
# server dall'evento di avvio. Il token sta nel Portachiavi legato a nome e configurazione: un login fatto con un nome o
# un indirizzo diverso qui risulta assente, come nei turni.
#   mcp-auth-check.sh <nome> <url>     exit 0 connesso · 1 serve il login · 2 altro (rete, server giù, uscita illeggibile)
# Costa una risposta di haiku (tetto 0,05 $). Come il servizio: senza CLAUDE_CONFIG_DIR, Portachiavi «Claude Code-credentials».
set -eu
NAME=${1:?nome del server}; URL=${2:?indirizzo del server}
CFG=$(printf '{"mcpServers":{"%s":{"type":"http","url":"%s"}}}' "$NAME" "$URL")
STATUS=$(cd "${TMPDIR:-/tmp}" && env -u CLAUDE_CONFIG_DIR claude -p --setting-sources "" --strict-mcp-config --mcp-config "$CFG" \
  --output-format stream-json --verbose --model haiku --max-budget-usd 0.05 "Rispondi solo OK" </dev/null 2>/dev/null | head -1 \
  | python3 -c 'import json,sys
try:
    d = json.loads(sys.stdin.readline())
    print(next((s["status"] for s in d.get("mcp_servers", []) if s.get("name") == sys.argv[1]), "assente"))
except Exception:
    print("illeggibile")' "$NAME") || true
echo "$NAME: $STATUS"
case $STATUS in connected) exit 0 ;; needs-auth) exit 1 ;; *) exit 2 ;; esac
