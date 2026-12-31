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
for(const r of rows)console.log("  "+r.project+" "+r.title.split(":")[0]+" "+r.status+" "+(r.duration/1000).toFixed(2)+" s");
' "$out" "$variant"
exit $rc
