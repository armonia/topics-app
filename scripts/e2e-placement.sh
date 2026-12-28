#!/usr/bin/env bash
# Where each e2e shard of a CI run goes: the PC first (free), then the Hetzner
# server of the run, then GitHub.
#
#   e2e-placement.sh '<shards JSON>' <pc label> <pc runners> <hetzner label> <hetzner runners> [<prep label>]
#
# Prints one JSON object, {"s1": "<label>", ..., "prep": "<label>"}, read by
# `runs-on` in ci.yml. A shard missing from it runs on ubuntu-latest, and so does
# `prepare-e2e` without "prep". The prep label is a runner of its own (one job):
# the caller passes it only when that runner is online.
#
# A self-hosted label never gets more shards than it has runners ONLINE. Every
# runner on those machines is ephemeral (one job, then gone), so a sixth shard on
# five runners would wait in the queue for a runner that never comes, and the run
# would hang: the server is deleted only after the shards end.
#
# "bundle" is the label of the run's booked Hetzner runners, for the `client-bundle`
# job: every shard waits for that job, and on GitHub it queued behind every other run
# while those runners sat booked and idle (11/12: main run 48696908665 held nodes 1-4
# for 2 h 20 with the shards never created). Only Hetzner: its runners are permanent and
# take the shards after the bundle, while the PC's are ephemeral (one job, then gone)
# and a runner spent on the bundle would leave a shard with none.
#
# Shard 0 (the touched specs, two minutes, pull requests only) goes last: the
# self-hosted slots are worth more on the long shards.
#
# Shard 1 is the LAST the PC takes. It holds `chat-tail-first.spec.ts`, which wants the curtain up
# within 1200 ms: on the PC it measured 872-2473 ms, on GitHub 351-969 (22 merge-group runs, 27 and
# 28/12). The shard passed 3 times out of 8 there and 14 out of 14 on GitHub, and each red cost the
# merge queue a run. The PC keeps as many shards as before, from 2 on.
set -euo pipefail

shards=${1:?shards JSON}
pc_label=${2:-}
pc_n=${3:-0}
hz_label=${4:-}
hz_n=${5:-0}
prep=${6:-}

[[ $pc_n =~ ^[0-9]+$ ]] || pc_n=0
[[ $hz_n =~ ^[0-9]+$ ]] || hz_n=0
[ -n "$pc_label" ] || pc_n=0
[ -n "$hz_label" ] || hz_n=0

jq -cn --argjson shards "$shards" \
  --arg pl "$pc_label" --argjson pn "$pc_n" \
  --arg hl "$hz_label" --argjson hn "$hz_n" --arg prep "$prep" '
  ([$shards[] | select(. != 0)] + [$shards[] | select(. == 0)]) as $order
  | ([$order[] | select(. > 1)] + [$order[] | select(. == 1)] + [$order[] | select(. == 0)])[:$pn] as $pc
  | ($order - $pc)[:$hn] as $hz
  | ([$pc[] | {("s\(.)"): $pl}] + [$hz[] | {("s\(.)"): $hl}] | add // {})
  | if $hn > 0 then . + {bundle: $hl} else . end
  | if $prep != "" then . + {prep: $prep} else . end'
