#!/usr/bin/env bash
# Regenerates the screenshot baselines in the pinned image and commits them on
# the current branch FROM THIS MACHINE. Why not let the bot push: GitHub holds
# every pull_request run started by a github-actions push in «action_required»,
# so a bot commit leaves the PR without CI until someone pushes again.
set -euo pipefail
branch=$(git branch --show-current)
git push -q origin "HEAD:$branch"
gh workflow run visual.yml --ref "$branch" -f update=true
sleep 10
id=$(gh run list -w visual.yml -b "$branch" -e workflow_dispatch -L 1 --json databaseId -q '.[0].databaseId')
echo "visual run $id: waiting"
gh run watch "$id" --exit-status > /dev/null
rm -rf tests/visual/__screenshots__ && mkdir -p tests/visual/__screenshots__
gh run download "$id" -n visual-baselines -D tests/visual/__screenshots__
git add -A tests/visual/__screenshots__
git diff --cached --quiet && { echo "baselines already current"; exit 0; }
git commit -qm "Baseline degli schermi rigenerate"
git push -q origin "HEAD:$branch"
echo "baselines committed and pushed: the PR CI compares them"
