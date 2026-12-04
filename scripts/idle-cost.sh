#!/bin/bash
# Idle cost of Topics: CPU and RSS of the server and of the app webview,
# sampled every STEP seconds for DURATION seconds. Prints median/p90 CPU and
# max RSS per process and exits 1 when a threshold is crossed.
# Usage: idle-cost.sh [duration_s=600] [step_s=5]
# Thresholds (env): MAX_SERVER_CPU_MEDIAN=15 MAX_WEBVIEW_CPU_MEDIAN=10
#                   MAX_SERVER_RSS_MB=1200 MAX_WEBVIEW_RSS_MB=1500
DURATION=${1:-600}; STEP=${2:-5}
MAX_SERVER_CPU_MEDIAN=${MAX_SERVER_CPU_MEDIAN:-15}
MAX_WEBVIEW_CPU_MEDIAN=${MAX_WEBVIEW_CPU_MEDIAN:-10}
MAX_SERVER_RSS_MB=${MAX_SERVER_RSS_MB:-1200}
MAX_WEBVIEW_RSS_MB=${MAX_WEBVIEW_RSS_MB:-1500}

server_pid() { pgrep -f "bun run .*topics-app/server.ts" | head -1; }
# The Topics webview is the WebContent process whose parent chain leads to the
# Topics app: pick the WebContent with the largest RSS among those launched by
# the Topics app (responsible pid), falling back to WEBVIEW_PID.
webview_pid() {
  [ -n "$WEBVIEW_PID" ] && { echo "$WEBVIEW_PID"; return; }
  local app; app=$(pgrep -f "Topics.app/Contents/MacOS" | head -1)
  for p in $(pgrep -f com.apple.WebKit.WebContent); do
    if [ -n "$app" ] && launchctl procinfo "$p" 2>/dev/null | grep -q "responsible pid = $app"; then echo "$p"; return; fi
  done
}
S=$(server_pid); W=$(webview_pid)
echo "server=$S webview=$W duration=${DURATION}s step=${STEP}s"
out=$(mktemp)
# cpu via cumulative cputime deltas, not ps %cpu (which is a decaying average)
cpu_s() { ps -o time= -p "$1" 2>/dev/null | awk -F'[:.]' '{ if (NF==4) print $1*3600+$2*60+$3+$4/100; else print $1*60+$2+$3/100 }'; }
prevS=$(cpu_s "$S"); prevW=$(cpu_s "$W")
end=$((SECONDS + DURATION))
while [ $SECONDS -lt $end ]; do
  sleep "$STEP"
  cs=$(cpu_s "$S"); cw=$(cpu_s "$W")
  rs=$(ps -o rss= -p "$S" | tr -d ' '); rw=$(ps -o rss= -p "$W" | tr -d ' ')
  echo "$(awk -v a="$cs" -v b="$prevS" -v s="$STEP" 'BEGIN{printf "%.1f",(a-b)/s*100}') $rs $(awk -v a="$cw" -v b="$prevW" -v s="$STEP" 'BEGIN{printf "%.1f",(a-b)/s*100}') $rw" >> "$out"
  prevS=$cs; prevW=$cw
done
stat() { sort -n | awk '{a[NR]=$1} END{printf "median=%.1f p90=%.1f max=%.1f", a[int((NR+1)/2)], a[int(NR*0.9)>0?int(NR*0.9):1], a[NR]}'; }
smed=$(awk '{print $1}' "$out" | sort -n | awk '{a[NR]=$1} END{print a[int((NR+1)/2)]}')
wmed=$(awk '{print $3}' "$out" | sort -n | awk '{a[NR]=$1} END{print a[int((NR+1)/2)]}')
srss=$(awk '{if($2>m)m=$2} END{print int(m/1024)}' "$out"); wrss=$(awk '{if($4>m)m=$4} END{print int(m/1024)}' "$out")
echo "server  cpu% $(awk '{print $1}' "$out" | stat)  rss_max=${srss}MB"
echo "webview cpu% $(awk '{print $3}' "$out" | stat)  rss_max=${wrss}MB"
rm -f "$out"
fail=0
awk -v v="$smed" -v t="$MAX_SERVER_CPU_MEDIAN" 'BEGIN{exit !(v>t)}' && { echo "FAIL server cpu median $smed > $MAX_SERVER_CPU_MEDIAN"; fail=1; }
awk -v v="$wmed" -v t="$MAX_WEBVIEW_CPU_MEDIAN" 'BEGIN{exit !(v>t)}' && { echo "FAIL webview cpu median $wmed > $MAX_WEBVIEW_CPU_MEDIAN"; fail=1; }
[ "$srss" -gt "$MAX_SERVER_RSS_MB" ] && { echo "FAIL server rss $srss > $MAX_SERVER_RSS_MB"; fail=1; }
[ "$wrss" -gt "$MAX_WEBVIEW_RSS_MB" ] && { echo "FAIL webview rss $wrss > $MAX_WEBVIEW_RSS_MB"; fail=1; }
exit $fail
