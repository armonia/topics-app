#!/usr/bin/env bash
# TEMPORARY: one measured run of terminal.spec.ts.  A = helper on the base, B = helper on this branch.
set -uo pipefail
variant="$1"
out="bench/$variant"
mkdir -p "$out"
helper=tests/e2e/helpers/terminal-workspace.ts
if [ "$variant" = A ]; then git show "$(git merge-base origin/main HEAD):$helper" > "$helper"; fi
STEPS_FILE="$PWD/$out/steps.jsonl" PLAYWRIGHT_JSON_OUTPUT_FILE="$out/report.json" \
  npx playwright test tests/e2e/terminal.spec.ts --reporter=list,json,./.github/perf-bench/steps-reporter.ts
rc=$?
git checkout -q -- "$helper"
node -e '
const fs=require("fs");const [out,v]=process.argv.slice(1);
const rows=fs.readFileSync(out+"/steps.jsonl","utf8").trim().split("\n").map(JSON.parse);
console.log("BENCH "+v+" "+rows.length+" runs, "+(rows.reduce((a,r)=>a+r.duration,0)/rows.length/1000).toFixed(2)+" s per test");
const walk=a=>a.flatMap(s=>[s,...walk(s.s||[])]);
const lines=rows.map(r=>{
  // The wait for the topic row: a duration near 5000 ms means the row never showed up.
  const w=walk(r.steps).filter(s=>/waitfor/i.test(s.t.replace(/ /g,""))&&/treeitem/i.test(s.t)).map(s=>s.d);
  return r.project+" "+r.title.split(":")[0]+" "+r.status+" "+(r.duration/1000).toFixed(2)+" s"+(w.length?" row-wait "+w.join(",")+" ms":"");
});
lines.forEach(l=>console.log("  "+l));
// Annotations are readable without a GitHub login, job logs are not.
console.log("::notice title=pair "+process.env.PAIR+" "+v+"::"+(rows.reduce((a,r)=>a+r.duration,0)/rows.length/1000).toFixed(2)+" s per test%0A"+lines.join("%0A"));
' "$out" "$variant"
exit $rc
