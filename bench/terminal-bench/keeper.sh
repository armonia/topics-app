#!/usr/bin/env bash
# Runs on the machine that holds the plan login while the pilot runs on a node:
# keeps the reverse tunnel up, pushes the serving accounts' usage to the node
# every minute, and unloads itself once the node's unit has ended.
#
# Env: NODE (ssh host), UNIT (systemd unit on the node), LABEL (launchd job),
# NODE_PORT (node side of the tunnel), LOCAL_PORT (model proxy on this machine),
# HUB_STATUS_URL (account engine status page), MAX_SEC (hard ceiling).
set -u
NODE="${NODE:?}" UNIT="${UNIT:?}" LABEL="${LABEL:?}"
NODE_PORT="${NODE_PORT:-3302}"
LOCAL_PORT="${LOCAL_PORT:-3391}"
HUB_STATUS_URL="${HUB_STATUS_URL:-http://127.0.0.1:3335/api/proxy-status}"
MAX_SEC="${MAX_SEC:-86400}"
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=10 -o ControlMaster=no -o ControlPath=none
  -o ServerAliveInterval=15 -o ServerAliveCountMax=3)
TUNNEL=""
trap '[ -z "$TUNNEL" ] || kill "$TUNNEL" 2>/dev/null' EXIT

# Worst window among the accounts serving requests now: available ones that the
# engine updated in the last 30 minutes. Prints nothing when there is none, so
# the node's copy goes stale and its guard stops the run.
usage() {
  curl -s -m 10 "$HUB_STATUS_URL" | python3 -c '
import json, sys, time
now = time.time()
serving = [a for a in json.load(sys.stdin)["accounts"]
           if (a.get("available") or a.get("inflight")) and now - (a.get("updatedAt") or 0) / 1000 < 1800]
if not serving:
    sys.exit(1)
pct = lambda k: round(max(a[k] for a in serving) * 100, 1)
print(json.dumps({"fiveHour": pct("utilization5h"), "weekly": pct("utilization7d")}))
'
}

while [ "$SECONDS" -lt "$MAX_SEC" ]; do
  if [ -z "$TUNNEL" ] || ! kill -0 "$TUNNEL" 2>/dev/null; then
    "${SSH[@]}" -N -o ExitOnForwardFailure=yes -R "127.0.0.1:$NODE_PORT:127.0.0.1:$LOCAL_PORT" "$NODE" &
    TUNNEL=$!
  fi
  if q="$(usage)" && [ -n "$q" ]; then
    echo "$(date -u +%FT%TZ) $q"
    printf '%s\n' "$q" | "${SSH[@]}" "$NODE" 'cat > /root/bench/quota.json.tmp && mv /root/bench/quota.json.tmp /root/bench/quota.json'
  else
    echo "$(date -u +%FT%TZ) usage unreadable or stale"
  fi
  state="$("${SSH[@]}" "$NODE" "systemctl is-active $UNIT" 2>/dev/null)"
  case "$state" in
    inactive | failed) echo "unit $state: done"; break ;;
  esac
  sleep 60
done
launchctl remove "$LABEL"
