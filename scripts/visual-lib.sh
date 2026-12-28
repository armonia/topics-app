# Shared by visual-pr.sh and visual-refresh.sh (sourced, not run).
SHOTS=tests/visual/__screenshots__
DECLARED=tests/visual/expected
LABEL=aggiorna-screenshot
# The screens a labelled PR changed: written by its `screens` job, kept as the artifact
# $LABELLED_ARTIFACT-<head sha>, read by the refresh (both names are repeated in visual.yml).
LABELLED_RECORD=labelled-screens.txt
LABELLED_ARTIFACT=visual-labelled
# The commit subject of a refresh on main: visual-refresh.sh looks it up to know what is new since.
REFRESH_SUBJECT="Screen baselines refreshed on main"
# With the merge queue busy, the refresh enters it as a PR from this branch, authored by this bot.
BASELINE_BRANCH=visual-baselines/main
BOT_NAME=visual-bot
BOT_EMAIL=visual-bot@users.noreply.github.com
# Overridable so the tests drive these scripts with a renderer that needs no browser.
VISUAL_TEST=${VISUAL_TEST:-"bun run test:visual --reporter=list"}

# The pngs under $2 that are new or differ from the copy in $1, relative to $2.
changed_shots() {
  local f
  (cd "$2" && find . -name '*.png' | sed 's#^\./##' | sort) | while IFS= read -r f; do
    cmp -s "$1/$f" "$2/$f" || printf '%s\n' "$f"
  done
}
