#!/bin/bash
# Mac side of a round (launchd job com.topics.tbench-keeper, loaded by `tbench start`).
# Keeps its own ssh tunnel from the node to the model hub, pushes the accounts' readings every
# minute, starts the unit again after a reboot of the node, and ends with the round.
# The node end of the tunnel is a socket only root can open: CI on the node cannot use it.
set -u
ROUND="${1:?round}"
NODE=topics-permanent-node
R=/root/bench/round
HUB=127.0.0.1:3336
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=10 -o ControlMaster=no -o ControlPath=none
  -o ServerAliveInterval=15 -o ServerAliveCountMax=3)
TUNNEL=""
trap '[ -z "$TUNNEL" ] || kill "$TUNNEL" 2>/dev/null' EXIT
say() { echo "$(date '+%F %T') $*"; }

readings() { # accounts and points per dollar; prints nothing when they cannot be read
  local token rate
  token="$(security find-generic-password -s topics -a agent-token -w)"
  rate="$(curl -sk -m 10 -H "x-agent-token: $token" https://127.0.0.1:3333/api/usage/quota-rate)"
  curl -s -m 10 http://127.0.0.1:3335/api/proxy-status | RATE="$rate" /usr/bin/python3 -c '
import json, os, sys, time
keep = ("available", "utilization5h", "utilization7d", "updatedAt")
accounts = [{k: a[k] for k in keep} for a in json.load(sys.stdin)["accounts"]]
try: rate = json.loads(os.environ["RATE"])["pointsPerUsd"]
except Exception: rate = None  # the node then uses its floor
print(json.dumps({"pushedAt": time.time(), "pointsPerUsd": rate, "accounts": accounts}))'
}

while :; do
  if [ -z "$TUNNEL" ] || ! kill -0 "$TUNNEL" 2>/dev/null; then
    # A socket left by a dropped tunnel makes the new one fail.
    "${SSH[@]}" "$NODE" "unlink $R/sock/hub/hub.sock" 2>/dev/null
    "${SSH[@]}" -N -o ExitOnForwardFailure=yes -R "$R/sock/hub/hub.sock:$HUB" "$NODE" &
    TUNNEL=$!
    say "tunnel opened"
    sleep 5
  fi
  q="$(readings)"
  if [ -n "$q" ]; then
    printf '%s\n' "$q" | "${SSH[@]}" "$NODE" "cat > $R/accounts.json.tmp && mv $R/accounts.json.tmp $R/accounts.json" || say "push failed"
  else
    say "accounts unreadable"
  fi
  state="$("${SSH[@]}" "$NODE" "test -f /root/bench/jobs/$ROUND/ENDED && echo ended || systemctl is-active tbench-round@$ROUND")"
  case "$state" in
    ended) say "round $ROUND ended"; break ;;
    inactive | failed) say "unit $state: starting it"
      "${SSH[@]}" "$NODE" "systemctl reset-failed tbench-round@$ROUND 2>/dev/null; systemctl start tbench-round@$ROUND" ;;
  esac
  sleep 60
done
