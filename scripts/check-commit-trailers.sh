#!/usr/bin/env bash
# Fails when a commit of the range carries an AI co-author trailer or the
# "Generated with Claude Code" line: the repo squashes with the commit
# messages, so they would land on main. Usage: check-commit-trailers.sh <base> <head>
set -euo pipefail
base="${1:?base}"; head="${2:-HEAD}"
bad=0
for sha in $(git rev-list --no-merges "$base..$head"); do
  if git log -1 --format=%B "$sha" | grep -Eiq '^co-authored-by:.*(claude|anthropic|noreply@anthropic\.com)|generated with .*claude code'; then
    echo "::error::commit ${sha:0:10} has a Claude trailer (Co-Authored-By or 'Generated with Claude Code')."
    echo "Remove it: git rebase -i $base (reword the commit and delete the line), or git commit --amend for the last one, then force-push."
    bad=1
  fi
done
exit $bad
