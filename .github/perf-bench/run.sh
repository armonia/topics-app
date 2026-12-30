#!/usr/bin/env bash
# TEMPORARY: one measured run of the sample, two Playwright processes like the e2e job.
# Usage: run.sh <A|B>   A = retain-on-failure (today), B = on-first-retry.
set -uo pipefail
variant="$1"
out="bench/$variant"
mkdir -p "$out"
git checkout -q -- playwright.config.ts
if [ "$variant" = B ]; then
  sed -i 's/VIDEO ? "on" : "retain-on-failure"/VIDEO ? "on" : "on-first-retry"/g' playwright.config.ts
  [ "$(grep -c 'VIDEO ? "on" : "on-first-retry"' playwright.config.ts)" = 4 ] || { echo "sed missed"; exit 1; }
fi
sync; sleep 20
export E2E_PROCS_PER_RUNNER=2
( while true; do echo "$(cut -d' ' -f1 /proc/loadavg) $(free -m | awk '/Mem/{print $3}')"; sleep 5; done ) > "$out/samples.txt" &
monitor=$!
cpu() { awk '/^cpu /{print $2+$3+$4+$7+$8" "$2+$3+$4+$5+$6+$7+$8}' /proc/stat; }
read -r busy0 all0 < <(cpu)
t0=$(date +%s)
pids=()
for k in 1 2; do
  readarray -t SELECTORS < "plan/shard-$k.txt"
  STEPS_FILE="$PWD/$out/steps-$k.jsonl" \
  PWTEST_CACHE_DIR="$RUNNER_TEMP/pw-cache-$variant-$k" \
  E2E_PORT=$((13910 + k - 1)) \
  PLAYWRIGHT_JSON_OUTPUT_FILE="$out/report-$k.json" \
    npx playwright test "${SELECTORS[@]}" --reporter=list,json,./.github/perf-bench/steps-reporter.ts --output="test-results/bench-$variant-$k" \
    > >(sed -u "s/^/[$variant p$k] /") 2>&1 &
  pids+=("$!")
done
rc=0
for p in "${pids[@]}"; do wait "$p" || rc=1; done
t1=$(date +%s)
read -r busy1 all1 < <(cpu)
kill "$monitor" 2>/dev/null || true
node -e '
const fs=require("fs");const [out,v,wall,busy,all,rc]=process.argv.slice(1);
const s=fs.readFileSync(out+"/samples.txt","utf8").trim().split("\n").map(l=>l.split(" ").map(Number));
const st={expected:0,unexpected:0,flaky:0,skipped:0};let sum=0;const red=[];
for(const k of [1,2]){const r=JSON.parse(fs.readFileSync(out+"/report-"+k+".json"));for(const key in st)st[key]+=r.stats[key];
const walk=(x)=>{for(const sp of x.specs||[])for(const t of sp.tests){for(const res of t.results)sum+=res.duration;if(t.status!=="expected"&&t.status!=="skipped")red.push(t.status+" "+t.projectName+" "+sp.file+":"+sp.line)}(x.suites||[]).forEach(walk)};r.suites.forEach(walk)}
const line={variant:v,wall:+wall,testSeconds:Math.round(sum/1000),load:+(s.reduce((a,b)=>a+b[0],0)/s.length).toFixed(2),peakMB:Math.max(...s.map(x=>x[1])),cpuBusyPct:+(100*busy/all).toFixed(1),...st,exit:+rc,red};
fs.writeFileSync(out+"/summary.json",JSON.stringify(line));console.log("BENCH "+JSON.stringify(line));
' "$out" "$variant" "$((t1 - t0))" "$((busy1 - busy0))" "$((all1 - all0))" "$rc"
git checkout -q -- playwright.config.ts
