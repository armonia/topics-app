# Release jobs never wait on a full node

## Why
10/12 15:45: release PRs (label `rilascio`, e.g. #2819 run 48568964061) waited 60+ minutes with gates/unit queued.
`scripts/light-placement.sh` sent a release's light jobs to `permanent-release` whenever ANY runner with that label was
online, busy or paused-by-governor, while the node sat at its cap (CI_MAX_JOBS=5, load 16/16) behind zenocms/quadra jobs
and the hosted pool had room. State of the art: GitHub merge queues and Buildkite priority queues give the shipping
change a dedicated or prioritised lane, never a shared queue of unknown length; we already have both lanes, we only
chose them blindly.

## What changes
1. `light-placement.sh`: a release goes to `permanent-release` only if an online runner there is IDLE; otherwise it
   follows the normal queue comparison (light pool / overflow / hosted) like any PR.
2. `ci-governor.py` `decide()`: units a queued `permanent-release` job waits for (`urgent`, from `queue_wants`) rank
   before every tier: they take the next free place ahead of rotation, starvation and other repos, and an idle awake
   runner of another repo yields its place. `max_jobs` and `LOAD_CAP` still hold; running Workers are never touched.

## BAR
- `bash scripts/light-placement.test.sh` exits 0, including "release runners busy, node full -> hosted" (red without 1).
- `python3 deploy/permanent-node/ci-governor.py --selftest` prints `selftest ok`, including the RELEASE case
  (cap full of other repos, release queued -> release woken first; over LOAD_CAP -> nothing).
- Metric: queue wait (created_at -> started_at) of light jobs of the last 20 release-PR CI runs, before vs after.

## Rollout (manual, on the permanent node)
`install -m755 deploy/permanent-node/ci-governor.py /usr/local/sbin/ci-governor && /usr/local/sbin/ci-governor --selftest && systemctl restart ci-governor`

## OUT
Runner count, governor caps, hosted plan, other lanes (quarantine, two-speed CI, immutable release).
