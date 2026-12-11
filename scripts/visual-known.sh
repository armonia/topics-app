#!/usr/bin/env bash
# Prints the layout defects of the last visual run on this branch as KNOWN
# entries with their counts, in the shape of tests/visual/known.json. CARD is the board card that closes them.
set -euo pipefail
card=${1:?usage: visual-known.sh <card-id>}
branch=$(git branch --show-current)
id=$(gh run list -w visual.yml -b "$branch" -L 1 --json databaseId -q '.[0].databaseId')
job=$(gh run view "$id" --json jobs -q '.jobs[]|select(.name=="screens")|.databaseId')
gh api "repos/{owner}/{repo}/actions/jobs/$job/logs" \
  | grep -o 'KNOWN-CANDIDATE {.*}' | sed 's/^KNOWN-CANDIDATE //' | sort -u \
  | CARD="$card" python3 -c 'import json,os,sys
print(json.dumps([dict(json.loads(l), card=os.environ["CARD"]) for l in sys.stdin], indent=1, ensure_ascii=False))'
