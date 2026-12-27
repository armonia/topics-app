#!/usr/bin/env bash
# The screens of a pull request (.github/workflows/visual.yml, job `screens`).
# HEAD is the merge of the branch into main, HEAD^1 is main.
#
# The branch never commits a baseline: two branches rewriting the same png
# conflict in the merge queue, and each conflict costs a second CI round. So the
# committed baselines may lag behind main, and a red against them proves nothing.
# On a red, main itself is rendered here and the branch is compared with THAT:
# what differs is the branch's own change, and it passes only when the branch
# declares every such screen (tests/visual/expected/) or carries the label.
#
# The one exception to "no baseline on a branch" is the refresh bot's own PR
# (visual-refresh.sh, busy merge queue): from its branch and by its author, it may
# change baselines and drop declarations, nothing else, and only with the pictures
# this very checkout draws, so it cannot smuggle in a visual change.
#
# Leaves the before/after/diff of the branch's change in $VISUAL_OUT.
# Env: LABELLED=true|false, HEAD_BRANCH (empty for a fork), VISUAL_OUT, VISUAL_BASE_SETUP (prepares a checkout).
set -euo pipefail
. "$(dirname "$0")/visual-lib.sh"
VISUAL_OUT=${VISUAL_OUT:-visual-diff}
BASE_SETUP=${VISUAL_BASE_SETUP:-"bun install --frozen-lockfile --ignore-scripts && npm rebuild node-pty && bun run scripts/fix-node-pty-exec-bit.ts && (cd client && bun install --frozen-lockfile) && bun run build:client"}

committed=$(git diff --name-only HEAD^1 HEAD -- "$SHOTS")
if [ "${HEAD_BRANCH:-}" = "$BASELINE_BRANCH" ] && [ "$(git log -1 --format=%ae HEAD^2)" = "$BOT_EMAIL" ]; then
  other=$({ git diff --name-only --no-renames HEAD^1 HEAD -- . ":(exclude)$SHOTS" ":(exclude)$DECLARED"
    git diff --name-only --no-renames --diff-filter=d HEAD^1 HEAD -- "$DECLARED"; })
  if [ -n "$other" ]; then
    echo "::error::the baseline PR changes more than baselines and consumed declarations:"
    echo "$other"
    exit 1
  fi
  tmp=$(mktemp -d)
  cp -R "$SHOTS" "$tmp/before"
  $VISUAL_TEST --update-snapshots=changed || { echo "::error::red beyond the pixels: the test log says why"; exit 1; }
  # Screens it did not commit may differ (undeclared on main: the refresh there is red for them).
  stale=$(changed_shots "$tmp/before" "$SHOTS" | sed "s#^#$SHOTS/#" | grep -Fxf <(printf '%s\n' "$committed") || true)
  git checkout -q -- "$SHOTS" && git clean -qfd -- "$SHOTS"
  if [ -n "$stale" ]; then
    echo "::error::these baselines are not what the code draws:"
    echo "$stale"
    exit 1
  fi
  echo "baseline PR: every committed picture is what the code draws"
  exit 0
fi
if [ -n "$committed" ]; then
  echo "::error::This branch changes reference screenshots, which only main writes. Undo with 'git checkout origin/main -- $SHOTS' and declare the screens in $DECLARED/<branch>.txt:"
  echo "$committed"
  exit 1
fi

if $VISUAL_TEST; then exit 0; fi

echo "::group::main, as it draws today"
tmp=$(mktemp -d)
git worktree add -q --detach "$tmp/base" HEAD^1
# A red invariant on main must not hide this branch's verdict: the pictures are what is wanted here.
(cd "$tmp/base" && bash -c "$BASE_SETUP" && { $VISUAL_TEST --update-snapshots=changed || true; })
rm -rf "$SHOTS" && cp -R "$tmp/base/$SHOTS" "$SHOTS"
cp -R "$tmp/base/$SHOTS" "$tmp/before"
git worktree remove --force "$tmp/base"
echo "::endgroup::"

# Green here: the branch moved nothing, main's committed baselines were simply behind.
if $VISUAL_TEST; then git checkout -q -- "$SHOTS"; exit 0; fi
# The next run wipes test-results: keep the pictures of the branch's change first.
mkdir -p "$VISUAL_OUT"
[ ! -d test-results/artifacts ] || cp -R test-results/artifacts/. "$VISUAL_OUT/"

# Rewriting the pictures passes unless something other than pixels is red (an invariant).
$VISUAL_TEST --update-snapshots=changed || { echo "::error::red beyond the pixels: the test log says why"; exit 1; }
changed_shots "$tmp/before" "$SHOTS" > "$tmp/changed.txt"
git checkout -q -- "$SHOTS" && git clean -qfd -- "$SHOTS"

if [ "${LABELLED:-false}" = true ]; then
  # The label covers these screens and no other: the refresh on main reads this record.
  cp "$tmp/changed.txt" "$VISUAL_OUT/$LABELLED_RECORD"
  echo "label $LABEL: every changed screen is declared"
  exit 0
fi
mapfile -t own < <(git diff --name-only --diff-filter=AM HEAD^1 HEAD -- "$DECLARED/*.txt")
if verdict=$(bun run scripts/visual-expected.ts "$tmp/changed.txt" ${own[@]+"${own[@]}"}); then
  echo "declared screen changes only: $verdict"
  exit 0
fi
echo "::error::screens changed and not declared in $DECLARED/<branch>.txt: $verdict"
exit 1
