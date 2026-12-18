#!/bin/bash
# E2E of the production fallback, never touching production (usage: prove-live-checkout-fallback.sh [scratch dir]):
# a throwaway "live" checkout refused on purpose, the fallback tree built from it,
# a server started from that tree on a test port with TOPICS_DATA_DIR on a COPY of
# the data (dispatch paused, scheduled jobs off, push subscriptions removed), healthz.
set -u
S="${1:-$(mktemp -d)}"
APP="${APP:-$HOME/Projects/Topics/topics-app}"  # the live checkout, only read (DB backed up, links)
WT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT=13391
mkdir -p "$S/home/.topics" "$S/state/data"

echo "== 1. throwaway live checkout (a main working tree), refused on purpose"
git clone -q --shared "$APP" "$S/live" || exit 1
git -C "$S/live" config topics.production true
git -C "$S/live" update-ref refs/remotes/origin/main "$(git -C "$APP" rev-parse origin/main)"
for rel in node_modules client/node_modules certs .env; do ln -s "$APP/$rel" "$S/live/$rel"; done
git -C "$S/live" -c core.hooksPath=/dev/null switch -q -c topics/refused-on-purpose
env "HOME=$S/home" TOPICS_PORT=9 TOPICS_ALARM_BANNER=0 bash "$WT/scripts/live-checkout-check.sh" "$S/live"; echo "check exit=$? (1 = refused)"

echo "== 2. fallback tree"
TREE=$(env "HOME=$S/home" "TOPICS_FALLBACK_TREE=$S/tree" bash "$WT/scripts/live-checkout-fallback.sh" "$S/live") || { echo "fallback failed"; exit 1; }
echo "tree=$TREE at $(git -C "$TREE" rev-parse --short HEAD) (origin/main $(git -C "$APP" rev-parse --short origin/main))"

echo "== 3. copy of the data, everything that acts on real work switched off"
sqlite3 "$APP/data/topics.db" ".backup '$S/state/data/topics.db'" || exit 1
sqlite3 "$S/state/data/topics.db" "UPDATE board_settings SET dispatch_paused=1, max_agents=0; UPDATE scheduled_jobs SET enabled=0; DELETE FROM push_subscriptions; UPDATE tasks SET status='backlog' WHERE status IN ('todo','in_progress');" || exit 1
echo "copy: $(du -h "$S/state/data/topics.db" | cut -f1), boards paused $(sqlite3 "$S/state/data/topics.db" 'select count(*) from board_settings where dispatch_paused=1'), jobs on $(sqlite3 "$S/state/data/topics.db" 'select count(*) from scheduled_jobs where enabled=1'), push subs $(sqlite3 "$S/state/data/topics.db" 'select count(*) from push_subscriptions')"

echo "== 4. server from the fallback tree, port $PORT"
cd "$TREE" || exit 1
env "DATA_DIR=$S/state/data" "TOPICS_DATA_DIR=$S/state" "TOPICS_LIVE_CHECKOUT=$S/live" "BUN_PORT=$PORT" "TOPICS_PUBLIC_DIR=$APP/public" \
  bash scripts/start-test-server.sh > "$S/server.log" 2>&1 &
echo $! > "$S/server.pid"
DS="$S/state/data/.topics-home/daemon-state.json"
code=000
for i in $(seq 1 90); do
  token=$(sed -n 's/.*"token"[[:space:]]*:[[:space:]]*"\([0-9a-f]\{64\}\)".*/\1/p' "$DS" 2>/dev/null | head -1)
  if [ -n "$token" ]; then
    code=$(curl -sk -m 3 -H "Authorization: Bearer $token" -o "$S/healthz.json" -w '%{http_code}' "https://127.0.0.1:$PORT/api/healthz" 2>/dev/null)
    [ "$code" = 404 ] && code=$(curl -sk -m 3 -H "Authorization: Bearer $token" -o "$S/healthz.json" -w "%{http_code}" "https://127.0.0.1:$PORT/__daemon/healthz" 2>/dev/null)
    [ "$code" = 200 ] && break
  fi
  sleep 2
done
echo "GET /api/healthz -> $code"; head -c 400 "$S/healthz.json"; echo
grep -E "running at|in ascolto|Database|dispatch" "$S/server.log" | head -6

echo "== 5. teardown"
pkill -TERM -P "$(cat "$S/server.pid")" 2>/dev/null; kill "$(cat "$S/server.pid")" 2>/dev/null; sleep 3
git -C "$S/live" worktree remove --force "$TREE" && echo "tree removed"
grep -E "\[DB\] (Opened|Created)" "$S/server.log"
