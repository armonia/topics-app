#!/usr/bin/env bash
# Probe of the token the release bump uses to open its PR (auto-bump-probe.yml, by hand).
# A PR opened with the GITHUB_TOKEN starts no pull_request CI, so the required check
# `verdict` never appears and the bump PR could never enter the merge queue. This opens a
# throwaway PR with GH_TOKEN, waits for a pull_request workflow run to exist on its head (any status: `verdict` is the
# last job and shows only when the CI ends),
# then closes the PR and drops the branch. It never queues anything and never touches main.
# Exit 0 = the token's events start the CI, 1 = they do not (or the PR could not be opened).
set -uo pipefail
branch="release-bump-probe/${GITHUB_RUN_ID:-$$}"
timeout_s=$(( ${PROBE_TIMEOUT_MIN:-10} * 60 ))
cleanup() { [ -n "${pr:-}" ] && gh pr close "$pr" --delete-branch >/dev/null 2>&1; git push origin --delete "$branch" >/dev/null 2>&1 || true; }
trap cleanup EXIT
git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git checkout -q -b "$branch"
git commit -q --allow-empty -m "chore(release): token probe"
git push -q origin "HEAD:refs/heads/$branch" || { echo "::error::probe branch not pushed"; exit 1; }
pr="$(gh pr create --base main --head "$branch" --title "chore(release): token probe (do not merge)" \
  --body "Throwaway PR of the release bump token probe: closed by the probe itself." | grep -oE '[0-9]+$' | tail -1)"
[ -n "$pr" ] || { echo "::error::probe PR not opened (token without pull-requests: write?)"; exit 1; }
head="$(gh pr view "$pr" --json headRefOid --jq .headRefOid)"
end=$(( $(date +%s) + timeout_s ))
while [ "$(date +%s)" -lt "$end" ]; do
  n="$(gh api "repos/${GITHUB_REPOSITORY}/actions/runs?head_sha=$head&event=pull_request" --jq "[.workflow_runs[] | select(.head_sha == \"$head\" and .event == \"pull_request\")] | length" 2>/dev/null || echo 0)"
  if [ "${n:-0}" -gt 0 ]; then echo "a CI run exists on PR #$pr: the token's events start the CI."; exit 0; fi
  sleep 20
done
echo "::error::no CI run on PR #$pr after ${PROBE_TIMEOUT_MIN:-10} min: the token's events start no CI, the bump PR would never enter the queue."
exit 1
