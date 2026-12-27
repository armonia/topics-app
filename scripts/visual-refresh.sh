#!/usr/bin/env bash
# Rewrites the baselines on main after a merge (.github/workflows/visual.yml, job `refresh`).
#
# Only the screens a merged pull request declared are rewritten; another screen
# that differs keeps its old baseline and turns this run red. The label declares
# the screens its OWN pull request changed, as recorded by that PR's screens job.
# Accepting everything is left to the manual run.
#
# Any push to main restarts every merge group in flight, so the push is direct only
# with an empty queue. The queue is almost never empty: with groups in it the commit
# enters it as a PR from $BASELINE_BRANCH (bot-push-main.sh, BOT_PUSH_ENQUEUE=1,
# which needs a token whose PRs start CI). Without that token a later run retries.
# Pull requests do not depend on these files being fresh (scripts/visual-pr.sh).
#
# Env: ACCEPT_ALL=true (manual run), BOT_PUSH_ENQUEUE, GITHUB_REPOSITORY, GH_TOKEN,
# ACTIONS_TOKEN (reads the records; defaults to GH_TOKEN), VISUAL_PUSH.
set -euo pipefail
. "$(dirname "$0")/visual-lib.sh"
PUSH=${VISUAL_PUSH:-"bash scripts/bot-push-main.sh"}
accept_all=${ACCEPT_ALL:-false}

export BOT_PUSH_WAIT_QUEUE=1 BOT_PUSH_BRANCH="$BASELINE_BRANCH" BOT_PUSH_WHAT="baseline refresh"
export BOT_PUSH_BODY="Screens redrawn on main after a merge, through the merge queue because it was busy. Only the refresh bot may commit them."
# A tick waits less than the schedule's period and the next one resumes. The guard is
# the queue's own check timeout: a healthy PR waiting for a build slot has no
# merge_group run yet, and pulling it out after 15 minutes would mean it never lands.
export BOT_PUSH_ENQUEUE_TIMEOUT_MIN=${BOT_PUSH_ENQUEUE_TIMEOUT_MIN:-25} BOT_PUSH_GUARD_MIN=${BOT_PUSH_GUARD_MIN:-180}

# A refresh PR still on its way: wait on it, redrawing now would only duplicate it.
if [ "${BOT_PUSH_ENQUEUE:-}" = 1 ]; then
  open=$(gh pr list --head "$BASELINE_BRANCH" --state open --json number --jq '.[0].number // empty')
  if [ -n "$open" ]; then
    rc=0; BOT_PUSH_RESUME=1 $PUSH || rc=$?
    case "$rc" in 0 | 4) exit 0 ;; *) exit "$rc" ;; esac
  fi
fi

since=$(git log -1 --format=%H --grep="^$REFRESH_SUBJECT")
# A refresh that went through the queue lands after merges it never drew: start from what it did draw.
if [ -n "$since" ]; then
  drawn=$(git log -1 --format=%B "$since" | sed -n 's/^Rendered-From: //p' | tail -1)
  since=${drawn:-$since}
fi
drawn=$(git rev-parse HEAD)
tmp=$(mktemp -d)
# Reading artifacts needs `actions: read`, which the bump token may lack.
actions_gh() { GH_TOKEN=${ACTIONS_TOKEN:-${GH_TOKEN:-}} gh "$@"; }
labelled=()
: > "$tmp/labelled.txt"
for sha in $(git log --format=%H -50 ${since:+"$since..HEAD"} -- client tests/visual); do
  while read -r pr head; do
    [ -n "$pr" ] || continue
    labelled+=("$pr")
    # A failed call stops here: committing without the record would leave this PR behind for good.
    run=$(actions_gh api "repos/$GITHUB_REPOSITORY/actions/artifacts?name=$LABELLED_ARTIFACT-$head&per_page=100" \
      -q "[.artifacts[] | select(.expired | not) | select(.workflow_run.head_sha == \"$head\")] | sort_by(.created_at) | last | .workflow_run.id // empty")
    if [ -z "$run" ]; then
      echo "::warning::#$pr carries $LABEL but its screens job recorded no changed screen: nothing is authorized by it"
      continue
    fi
    record=$(mktemp -d)
    actions_gh run download "$run" -R "$GITHUB_REPOSITORY" -n "$LABELLED_ARTIFACT-$head" -D "$record"
    cat "$record/$LABELLED_RECORD" >> "$tmp/labelled.txt"
  done < <(gh api "repos/$GITHUB_REPOSITORY/commits/$sha/pulls" -q ".[] | select(.labels | map(.name) | index(\"$LABEL\")) | \"\(.number) \(.head.sha)\"" 2>/dev/null || true)
done

mapfile -t declarations < <(git ls-files -- "$DECLARED/*.txt")
cp -R "$SHOTS" "$tmp/before"
$VISUAL_TEST --update-snapshots=changed || { echo "::error::main is red beyond the pixels: no baseline written"; exit 1; }
changed_shots "$tmp/before" "$SHOTS" > "$tmp/changed.txt"

code=0
if [ "$accept_all" != true ]; then
  if ! verdict=$(bun run scripts/visual-expected.ts "$tmp/changed.txt" "$tmp/labelled.txt" ${declarations[@]+"${declarations[@]}"}); then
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
export GIT_COMMITTER_NAME="$BOT_NAME" GIT_COMMITTER_EMAIL="$BOT_EMAIL"
git commit --author="$BOT_NAME <$BOT_EMAIL>" -qm "$REFRESH_SUBJECT [skip ci]" -m "$list" \
  -m "Req: LAYOUT-44"$'\n'"Rendered-From: $drawn"
# main may have moved while the screens were drawn; the newer merge has a run of its own.
git pull -q --rebase origin main
rc=0; $PUSH || rc=$?
case "$rc" in
  0) for pr in ${labelled[@]+"${labelled[@]}"}; do gh pr edit "$pr" -R "$GITHUB_REPOSITORY" --remove-label "$LABEL" || true; done ;;
  2 | 4) echo "::notice::main moved, or the merge queue is busy or still holds the baseline PR: a later run finishes" ;;
  *) exit "$rc" ;;
esac
exit "$code"
