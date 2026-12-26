#!/usr/bin/env bash
# Rewrites the baselines on main after a merge (.github/workflows/visual.yml, job `refresh`).
#
# Only the screens a merged pull request declared are rewritten; another screen
# that differs keeps its old baseline and turns this run red. The push waits for
# an empty merge queue, since any push to main restarts every group in flight: a
# later run (next merge, or the schedule) picks it up, and pull requests do not
# depend on these files being fresh (scripts/visual-pr.sh).
#
# Env: ACCEPT_ALL=true (manual run), GITHUB_REPOSITORY, GH_TOKEN, VISUAL_PUSH.
set -euo pipefail
. "$(dirname "$0")/visual-lib.sh"
PUSH=${VISUAL_PUSH:-"bash scripts/bot-push-main.sh"}
accept_all=${ACCEPT_ALL:-false}

since=$(git log -1 --format=%H --grep="^$REFRESH_SUBJECT")
labelled=()
for sha in $(git log --format=%H -50 ${since:+"$since..HEAD"} -- client tests/visual); do
  for pr in $(gh api "repos/$GITHUB_REPOSITORY/commits/$sha/pulls" -q ".[] | select(.labels | map(.name) | index(\"$LABEL\")) | .number" 2>/dev/null || true); do
    labelled+=("$pr")
  done
done
[ ${#labelled[@]} -eq 0 ] || accept_all=true

mapfile -t declarations < <(git ls-files -- "$DECLARED/*.txt")
tmp=$(mktemp -d)
cp -R "$SHOTS" "$tmp/before"
$VISUAL_TEST --update-snapshots=changed || { echo "::error::main is red beyond the pixels: no baseline written"; exit 1; }
changed_shots "$tmp/before" "$SHOTS" > "$tmp/changed.txt"

code=0
if [ "$accept_all" != true ]; then
  if ! verdict=$(bun run scripts/visual-expected.ts "$tmp/changed.txt" ${declarations[@]+"${declarations[@]}"}); then
    code=1
    echo "::error::main draws screens nobody declared, their baselines stay: $verdict. If wanted, run this workflow on main with update=true."
    # Put the undeclared ones back.
    bun -e 'for (const f of JSON.parse(process.argv[1]).outside) console.log(f)' "$verdict" | while IFS= read -r f; do
      if [ -f "$tmp/before/$f" ]; then cp "$tmp/before/$f" "$SHOTS/$f"; else rm -f "$SHOTS/$f"; fi
    done
  fi
fi

[ ${#declarations[@]} -eq 0 ] || git rm -q -- "${declarations[@]}"
git add -A "$SHOTS"
if git diff --cached --quiet; then echo "baselines already current"; exit "$code"; fi
list=$(git diff --cached --name-only -- "$SHOTS" | sed 's#.*__screenshots__/##;s/^/- /')
export GIT_COMMITTER_NAME="visual-bot" GIT_COMMITTER_EMAIL="visual-bot@users.noreply.github.com"
git commit --author="$GIT_COMMITTER_NAME <$GIT_COMMITTER_EMAIL>" -qm "$REFRESH_SUBJECT [skip ci]" -m "$list"
# main may have moved while the screens were drawn; the newer merge has a run of its own.
git pull -q --rebase origin main
rc=0; BOT_PUSH_WAIT_QUEUE=1 $PUSH || rc=$?
case "$rc" in
  0) for pr in ${labelled[@]+"${labelled[@]}"}; do gh pr edit "$pr" -R "$GITHUB_REPOSITORY" --remove-label "$LABEL" || true; done ;;
  2 | 4) echo "::notice::main moved or the merge queue is busy: a later run writes the baselines" ;;
  *) exit "$rc" ;;
esac
exit "$code"
