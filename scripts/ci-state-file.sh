#!/usr/bin/env bash
# Data the CI measures (shard durations, mutation baseline) lives on the `ci-state` branch, never on
# main: a direct push to main changes the base of the merge queue and GitHub rebuilds every group
# waiting in it from scratch (measured 12/12: one bot push reset five groups, 35-45 min each).
#
#   ci-state-file.sh get NAME DEST       copy NAME from ci-state to DEST; when the branch or the file is
#                                        missing DEST is left alone (the copy on main is the seed).
#   ci-state-file.sh put NAME SRC MSG    commit SRC as NAME on ci-state and push, retrying on a race.
#                                        Nothing is committed when the content is unchanged.
set -euo pipefail
cmd=${1:?usage: get NAME DEST | put NAME SRC MSG}
name=${2:?name}
branch=${CI_STATE_BRANCH:-ci-state}
# `--depth=1` only in CI, where the clone is already short. By hand it would cut the history of the
# whole checkout (and of its worktrees), and git then stops using the commit graph.

case "$cmd" in
  get)
    dest=${3:?dest}
    if git fetch --no-tags ${CI:+--depth=1} origin "$branch" 2>/dev/null && git cat-file -e "FETCH_HEAD:$name" 2>/dev/null; then
      git show "FETCH_HEAD:$name" > "$dest"
      echo "$name: read from $branch"
    else
      echo "$name: not on $branch, keeping the copy in the checkout"
    fi
    ;;
  put)
    src=${3:?src}; msg=${4:?message}
    git config user.name >/dev/null 2>&1 || git config user.name "github-actions[bot]"
    git config user.email >/dev/null 2>&1 || git config user.email "github-actions[bot]@users.noreply.github.com"
    state="${RUNNER_TEMP:-/tmp}/ci-state-put"
    for attempt in 1 2 3 4 5; do
      rm -rf "$state"; git worktree prune
      if git fetch --no-tags ${CI:+--depth=1} origin "$branch" 2>/dev/null; then
        git worktree add -f --detach "$state" FETCH_HEAD
      else
        git worktree add -f --orphan -b "$branch" "$state"
      fi
      cp "$src" "$state/$name"
      git -C "$state" add "$name"
      if git -C "$state" diff --cached --quiet; then echo "$name: unchanged on $branch"; exit 0; fi
      git -C "$state" commit -qm "$msg"
      if git -C "$state" push origin "HEAD:refs/heads/$branch"; then exit 0; fi
      git worktree remove -f "$state" 2>/dev/null || true
      git branch -D "$branch" 2>/dev/null || true
      sleep $((attempt * 3))
    done
    echo "::error::could not push $name to $branch after 5 attempts"
    exit 1
    ;;
  *) echo "unknown command: $cmd" >&2; exit 64 ;;
esac
