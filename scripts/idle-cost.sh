#!/bin/bash
# Idle cost of Topics: CPU and memory of the server and of the app webview,
# sampled every STEP seconds for DURATION seconds. Prints median/p90 CPU and
# max memory per process and exits 1 when a threshold is crossed.
# Usage: idle-cost.sh [duration_s=600] [step_s=5]
# Thresholds (env): MAX_SERVER_CPU_MEDIAN=15 MAX_WEBVIEW_CPU_MEDIAN=10
#                   MAX_SERVER_RSS_MB=1200 MAX_WEBVIEW_RSS_MB=1500
#                   MAX_SHELL_CPU_MEDIAN=3
# The app shell (the Tauri process, Topics.app/Contents/MacOS) and the WebKit GPU
# process are read in the same loop and by the same method (card 1bc4902a, 2026-12-20).
# The at-rest bar of that card (5 minutes, one chat open: shell < 3%, renderer
# < 600 MB) is: MAX_WEBVIEW_RSS_MB=600 scripts/idle-cost.sh 300 5
# WARMUP_S=0: seconds after the server's start that are not judged (the boot
# peak). Declared in the output whenever it skips anything.
#
# MEMORY IS phys_footprint, NOT RSS (2026-12-04). RSS also counts file pages
# the kernel can drop at will (transcripts read, the database): the server
# showed RSS 2709 MB with a footprint of 500 MB. `footprint` is what Activity
# Monitor and `top -stats mem` call memory; RSS is the fallback only where the
# tool is missing.
DURATION=${1:-600}; STEP=${2:-5}
MAX_SERVER_CPU_MEDIAN=${MAX_SERVER_CPU_MEDIAN:-15}
MAX_WEBVIEW_CPU_MEDIAN=${MAX_WEBVIEW_CPU_MEDIAN:-10}
MAX_SERVER_RSS_MB=${MAX_SERVER_RSS_MB:-1200}
MAX_WEBVIEW_RSS_MB=${MAX_WEBVIEW_RSS_MB:-1500}
MAX_SHELL_CPU_MEDIAN=${MAX_SHELL_CPU_MEDIAN:-3}

# ps time formats: macOS "MMM:SS.cc" (minutes can exceed 59), Linux
# "[DD-]HH:MM:SS"; the day prefix and the hour field must both be honoured.
parse_cputime() { awk '{ t=$1; d=0; if (index(t,"-")) { d=substr(t,1,index(t,"-")-1); t=substr(t,index(t,"-")+1) }
  n=split(t,f,":"); s=0; for (i=1;i<=n;i++) s=s*60+f[i]; printf "%.2f\n", d*86400+s }'; }
[ "$1" = "--parse-cputime" ] && { echo "$2" | parse_cputime; exit 0; }
# Memory in KB from `footprint` output ("phys_footprint: 511 MB"), else the RSS (KB) given as $1.
footprint_kb() { awk -v rss="$1" '/phys_footprint:/ { v=$2; u=$3; k=(u=="GB")?1048576:(u=="MB")?1024:(u=="KB")?1:1/1024; print int(v*k); found=1; exit }
  END { if (!found) print rss }'; }
[ "$1" = "--footprint-kb" ] && { footprint_kb "$3" < "$2"; exit 0; }
mem_kb() { local rss; rss=$(ps -o rss= -p "$1" 2>/dev/null | tr -d ' '); footprint "$1" 2>/dev/null | footprint_kb "${rss:-0}"; }
WARMUP_S=${WARMUP_S:-0}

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
  # launchctl procinfo needs root on recent macOS: fall back to the largest
  # WebContent born within 30 s of the app.
  [ -z "$app" ] && return
  local born; born=$(ps -o etime= -p "$app" | tr -d ' ' | parse_cputime)
  for p in $(pgrep -f com.apple.WebKit.WebContent); do
    local e; e=$(ps -o etime= -p "$p" | tr -d ' ' | parse_cputime)
    awk -v a="$born" -v b="$e" 'BEGIN{d=a-b; exit !(d>=0 && d<=30)}' && echo "$(ps -o rss= -p "$p" | tr -d ' ') $p"
  done | sort -rn | awk 'NR==1{print $2}'
}
shell_pid() { pgrep -f "Topics.app/Contents/MacOS" | head -1; }
# The WebKit GPU process of the app: the largest com.apple.WebKit.GPU (there is one per app).
gpu_pid() { for p in $(pgrep -f com.apple.WebKit.GPU); do echo "$(ps -o rss= -p "$p" | tr -d ' ') $p"; done | sort -rn | awk 'NR==1{print $2}'; }
S=$(server_pid); W=$(webview_pid); A=$(shell_pid); G=$(gpu_pid)
echo "server=$S webview=$W shell=${A:-none} gpu=${G:-none} duration=${DURATION}s step=${STEP}s memory=phys_footprint"
if [ "$WARMUP_S" -gt 0 ]; then
  up=$(ps -o etime= -p "$S" | tr -d ' ' | parse_cputime); wait_s=$(awk -v w="$WARMUP_S" -v u="$up" 'BEGIN{d=w-u; print (d>0)?int(d+1):0}')
  [ "$wait_s" -gt 0 ] && { echo "warmup: server up ${up}s, skipping ${wait_s}s of boot (WARMUP_S=$WARMUP_S)"; sleep "$wait_s"; }
fi
out=$(mktemp)
# cpu via cumulative cputime deltas, not ps %cpu (which is a decaying average)
cpu_s() { ps -o time= -p "$1" 2>/dev/null | parse_cputime; }
prevS=$(cpu_s "$S"); prevW=$(cpu_s "$W"); prevA=$(cpu_s "${A:-0}"); prevG=$(cpu_s "${G:-0}")
end=$((SECONDS + DURATION))
while [ $SECONDS -lt $end ]; do
  sleep "$STEP"
  cs=$(cpu_s "$S"); cw=$(cpu_s "$W"); ca=$(cpu_s "${A:-0}"); cg=$(cpu_s "${G:-0}")
  rs=$(mem_kb "$S"); rw=$(mem_kb "$W")
  echo "$(awk -v a="$cs" -v b="$prevS" -v s="$STEP" 'BEGIN{printf "%.1f",(a-b)/s*100}') $rs $(awk -v a="$cw" -v b="$prevW" -v s="$STEP" 'BEGIN{printf "%.1f",(a-b)/s*100}') $rw $(awk -v a="${ca:-0}" -v b="${prevA:-0}" -v s="$STEP" 'BEGIN{printf "%.1f",(a-b)/s*100}') $(awk -v a="${cg:-0}" -v b="${prevG:-0}" -v s="$STEP" 'BEGIN{printf "%.1f",(a-b)/s*100}')" >> "$out"
  prevS=$cs; prevW=$cw; prevA=$ca; prevG=$cg
done
stat() { sort -n | awk '{a[NR]=$1} END{printf "median=%.1f p90=%.1f max=%.1f", a[int((NR+1)/2)], a[int(NR*0.9)>0?int(NR*0.9):1], a[NR]}'; }
smed=$(awk '{print $1}' "$out" | sort -n | awk '{a[NR]=$1} END{print a[int((NR+1)/2)]}')
wmed=$(awk '{print $3}' "$out" | sort -n | awk '{a[NR]=$1} END{print a[int((NR+1)/2)]}')
srss=$(awk '{if($2>m)m=$2} END{print int(m/1024)}' "$out"); wrss=$(awk '{if($4>m)m=$4} END{print int(m/1024)}' "$out")
echo "server  cpu% $(awk '{print $1}' "$out" | stat)  mem_max=${srss}MB"
echo "webview cpu% $(awk '{print $3}' "$out" | stat)  mem_max=${wrss}MB"
amed=$(awk '{print $5}' "$out" | sort -n | awk '{a[NR]=$1} END{print a[int((NR+1)/2)]}')
[ -n "$A" ] && echo "shell   cpu% $(awk '{print $5}' "$out" | stat)"
[ -n "$G" ] && echo "gpu     cpu% $(awk '{print $6}' "$out" | stat)"
rm -f "$out"
fail=0
[ -n "$A" ] && awk -v v="$amed" -v t="$MAX_SHELL_CPU_MEDIAN" 'BEGIN{exit !(v>t)}' && { echo "FAIL shell cpu median $amed > $MAX_SHELL_CPU_MEDIAN"; fail=1; }
awk -v v="$smed" -v t="$MAX_SERVER_CPU_MEDIAN" 'BEGIN{exit !(v>t)}' && { echo "FAIL server cpu median $smed > $MAX_SERVER_CPU_MEDIAN"; fail=1; }
awk -v v="$wmed" -v t="$MAX_WEBVIEW_CPU_MEDIAN" 'BEGIN{exit !(v>t)}' && { echo "FAIL webview cpu median $wmed > $MAX_WEBVIEW_CPU_MEDIAN"; fail=1; }
[ "$srss" -gt "$MAX_SERVER_RSS_MB" ] && { echo "FAIL server memory $srss > $MAX_SERVER_RSS_MB"; fail=1; }
[ "$wrss" -gt "$MAX_WEBVIEW_RSS_MB" ] && { echo "FAIL webview memory $wrss > $MAX_WEBVIEW_RSS_MB"; fail=1; }
exit $fail
