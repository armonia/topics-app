#!/usr/bin/env bash
# Body of tbench-round@<name>.service: brings up docker, the relay and the meter, runs
# the round, and waits when the brake closed for something that passes (no account with
# room, tunnel down, disk). jobs/<name>/ENDED says why it is over; nothing starts it again after that.
set -uo pipefail
export ROUND_NAME="$1" BASE=/root/bench/round HOME=/root
cd "$BASE"
JOBS=/root/bench/jobs/$ROUND_NAME
mkdir -p "$JOBS"
log() { echo "$(date -u +%FT%TZ) $*"; }
finish() { log "ENDED: $*"; echo "$*" > "$JOBS/ENDED"; exit 0; }
[ -f "$JOBS/ENDED" ] && { log "already ended: $(cat "$JOBS/ENDED")"; exit 0; }
set -a; . "$BASE/common.env"; . "$BASE/$ROUND_NAME.env"; set +a
[ -s "$TOPICS_BENCH_BUNDLE" ] || finish "no bundle at $TOPICS_BENCH_BUNDLE"

systemctl start docker
for _ in $(seq 60); do ip -4 addr show docker0 2>/dev/null | grep -q 172.17.0.1 && break; sleep 2; done
bash "$BASE/cleanup.sh"
/root/bench/hv/bin/python "$BASE/meter.py" &
METER=$!
sleep 3
docker run -d --rm --name tbench-relay -p 172.17.0.1:3302:3302 -v "$BASE/sock/box:/sock" \
  -v /root/bench/relay-box.py:/relay-box.py:ro python:3.12-slim python3 /relay-box.py box > /dev/null || exit 1
sleep 2

export QUOTA_COMMAND="python3 $BASE/quota-command.py"
tries=0
while :; do
  kill -0 "$METER" 2>/dev/null || { log "meter down"; exit 1; }  # systemd starts everything again
  [ -f "$JOBS/STOP" ] && finish "STOP file"
  if ! why=$($QUOTA_COMMAND 2>&1 > /dev/null); then
    grep -q '"final": true' last-check.json && finish "$why"
    log "waiting: $why"; sleep 300; continue
  fi
  bash "$BASE/repo/bench/terminal-bench/run-round.sh"; code=$?
  case $code in
    0) finish "complete" ;;
    3) [ -f "$JOBS/STOP" ] && finish "STOP file"
       # The check passed and the brake still closed: the round's own ceiling.
       grep -q '"ok": true' last-check.json && finish "limit of the round reached"
       sleep 60 ;;
    *) tries=$((tries + 1)); log "run-round exit $code, attempt $tries of 3"
       [ $tries -lt 3 ] || finish "some trials never came to a check"
       sleep 60 ;;
  esac
done
