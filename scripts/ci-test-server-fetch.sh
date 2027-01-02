#!/usr/bin/env bash
# Puts in place the test server another run compiled, or exits 1 and the caller compiles it.
#
#   ci-test-server-fetch.sh <key from ci-test-server-key.sh>
#
# An artifact, not a cache entry: on 02/01/2027 the 10 GB of caches were full, and the entry was
# evicted twice within the hour, once 21 minutes after it was written.
# Only from a run of main in this repository, or of this very branch: a fork can name its
# artifact and its branch as it likes, and this program is then run with the token of the job.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

key="$1"
api="repos/$GITHUB_REPOSITORY/actions/artifacts"
id="$(
  gh api "$api?name=$key&per_page=50" |
    jq -r --arg branch "${GITHUB_REF_NAME:-main}" '[.artifacts[]
      | select(.expired | not)
      | select(.workflow_run.head_repository_id == .workflow_run.repository_id)
      | select(.workflow_run.head_branch == "main" or .workflow_run.head_branch == $branch)][0].id // empty'
)"
[ -n "$id" ] || { echo "No compiled server under $key yet."; exit 1; }
zip="$(mktemp)"
trap 'rm -f "$zip"' EXIT
gh api "$api/$id/zip" > "$zip"
unzip -qo "$zip" server-rs/target/release/topics-server-rs native/turn-host/target/release/turn-host
echo "The compiled server of $key is in place (artifact $id)."
