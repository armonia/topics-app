#!/usr/bin/env bash
# Push HEAD to main from a workflow: the release bump (auto-bump.yml), the shard
# durations (e2e-nightly.yml) and the mutation baseline (mutation.yml).
#
# WHY A DEPLOY KEY. main sits behind a merge queue ruleset, and a direct push is
# refused unless the pusher is a bypass actor. GitHub refuses the GitHub Actions
# app as a bypass actor (422 "Actor GitHub Actions integration must be part of
# the ruleset source or owner organization"), so the bots push over SSH with a
# write deploy key of this repo only, and the ruleset bypasses `DeployKey`.
#
# WITHOUT THE KEY, TODAY'S PUSH. When MAIN_PUSH_DEPLOY_KEY is unset or empty the
# push goes through `origin` with the GITHUB_TOKEN of actions/checkout, exactly
# as before. That lets this land before the ruleset is switched on.
#
# A push with the deploy key DOES start `on: push` workflows (the GITHUB_TOKEN
# one does not): every caller writes a skip-ci marker in its commit message, so
# a bot commit starts no CI. The release gate refuses a bump tip anyway.
#
# THE MERGE QUEUE MUST BE EMPTY. Every push to main restarts all the merge groups
# in flight from scratch. With BOT_PUSH_WAIT_QUEUE=1 (the release bump only) the
# script checks the queue of main once: with groups in it, it pushes nothing and
# exits 4, and the caller's next tick tries again. It does not wait: the queue
# empties when its last group merges, which moves main, so a push after a wait
# would be refused as non-fast-forward anyway (a tick lost for nothing). A queue
# that cannot be read is an ::error:: and exit 1, never a push and never a quiet
# skip, so a token without access shows up on the first tick. Needs GH_TOKEN and
# GITHUB_REPOSITORY for the GraphQL query.
#
# Exit codes: 4 groups in the merge queue, nothing pushed (next tick). 0 pushed. 2 a real non-fast-forward (main moved under us): the
# caller gives up quietly and the next tick retries. 1 anything else (GH013 from
# the ruleset, revoked key, missing secret, auth): that never heals by retrying,
# so it is an `::error::` and a red job, not a silent "main moved".
set -uo pipefail

out="$(mktemp "${RUNNER_TEMP:-/tmp}/main-push-out.XXXXXX")"
dir=""
trap 'rm -rf "$out" ${dir:+"$dir"}' EXIT

# Runs the push, echoes git's output, and maps the failure to the codes above.
push() {
  "$@" > "$out" 2>&1
  local rc=$?
  cat "$out"
  [ "$rc" -eq 0 ] && return 0
  if grep -qE 'GH013|[Pp]ermission denied|[Aa]uthentication failed|denied to|Could not read from remote|protected branch' "$out"; then
    echo "::error::push to main refused by the ruleset or auth (MAIN_PUSH_DEPLOY_KEY secret missing, key revoked, or DeployKey not a bypass actor): nothing shipped, fix the key or the ruleset."
    return 1
  fi
  if grep -qE 'non-fast-forward|\(fetch first\)' "$out"; then
    return 2
  fi
  echo "::error::push to main failed for an unknown reason (output above): nothing shipped."
  return 1
}

# Prints the number of entries in the merge queue of main, "0" when the repo has
# no queue, and fails when the answer cannot be read.
queue_size() {
  local n
  n="$(gh api graphql \
    -f owner="${GITHUB_REPOSITORY%%/*}" -f name="${GITHUB_REPOSITORY#*/}" \
    -f query='query($owner:String!,$name:String!){repository(owner:$owner,name:$name){mergeQueue(branch:"main"){entries{totalCount}}}}' \
    --jq '.data.repository.mergeQueue.entries.totalCount // 0' 2>/dev/null)" || return 1
  case "$n" in ''|*[!0-9]*) return 1 ;; esac
  echo "$n"
}

if [ "${BOT_PUSH_WAIT_QUEUE:-}" = "1" ]; then
  if ! groups="$(queue_size)"; then
    echo "::error::the merge queue of main cannot be read (GH_TOKEN, permissions or GitHub): the bump was NOT pushed, a push now could restart every group in the queue."
    exit 1
  fi
  if [ "$groups" -gt 0 ]; then
    echo "merge queue of main has $groups group(s): bump not pushed, the next tick retries."
    exit 4
  fi
fi

if [ -z "${MAIN_PUSH_DEPLOY_KEY:-}" ]; then
  push git push origin "HEAD:main"
  exit $?
fi

dir="$(mktemp -d "${RUNNER_TEMP:-/tmp}/main-push.XXXXXX")"
umask 077
printf '%s\n' "$MAIN_PUSH_DEPLOY_KEY" > "$dir/key"
chmod 600 "$dir/key"
# GitHub's published ed25519 host key, pinned: no trust-on-first-use in CI.
# https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints
host="github.com"
echo "$host ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl" > "$dir/known_hosts"

export GIT_SSH_COMMAND="ssh -F /dev/null -i $dir/key -o IdentitiesOnly=yes -o IdentityAgent=none -o UserKnownHostsFile=$dir/known_hosts -o StrictHostKeyChecking=yes"
push git push "git@$host:${GITHUB_REPOSITORY}.git" "HEAD:main"
exit $?
