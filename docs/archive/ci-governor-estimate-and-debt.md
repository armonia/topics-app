# CI governor switches and CI runner debt (card f54edd6b)

Estimate, not a measurement: the governor logs live on the permanent node, not in
this repo. Every figure below is tagged **in repo** (verifiable from a file at the
cited place) or **not verifiable here** (needs the node journal).

## 1. Governor: pause/resume switches per day

| Figure | Source | Status |
|---|---|---|
| 1738 pause/resume lines in 24 h, 240 in the worst hour (12/12, load swinging 15.6/17.8 around cap 16) | `LOAD_MARGIN` comment, `deploy/permanent-node/ci-governor.py` | in repo |
| 374 of 482 data wakes in 24 h were empty long-poll answers, 303 re-paused within a minute | `wake_on_data` docstring, same file | in repo |
| 1781 switches/day today, about 1104 after the change | card text | not verifiable here |

Reading the numbers: each empty-answer wake that is re-paused costs two switches
(resume, then pause), so 303 x 2 = 606 switches/day are pure noise. That is within
about 10% of the 1781 - 1104 = 677 drop the card expects, so the estimate is
consistent with `queue_known` (empty answers never wake once the queue view is
fresh). The remaining ~70 would be the hysteresis effect of `LOAD_MARGIN` on the
zenocms runners. To turn the estimate into a measure: count
`journalctl -u ci-governor --since "24 h ago" | grep -cE "pause|resume"` before and
after on the node.

**zenocms-runner trips (scatti).** The 23/11 incident in the `PROBE_WINDOW` comment:
`zenocms-runner@1` was frozen with SIGSTOP in the second GitHub handed it a job, and
the job timed out after 10 minutes. The load swing above paused and resumed two
zenocms runners every 10-20 s (12/12 03:34-03:46Z). Both are the same mechanism:
freezing a Listener that is about to receive work.

**Size discrimination.** Empty broker answer: 236-244 bytes. Real message (a job or
a label change): 326 or more (1240 + 120 wakes measured 22-25/11); the threshold is
`REAL_MSG_MIN = 300`. A job message seen in the self-test is 570 bytes
(`ci-governor.py`, `data_replay(loads, {30: 570}, ...)`). The gap between 244 and 326
is wide, so the byte test is safe; the 570 B case is just a typical job.

## 2. CI debt

| Item | Fact | Status |
|---|---|---|
| `scripts/light-placement.test.sh` coverage | tagged `@covers GATE-25, GATE-38`; both ids exist in `openspec/specs/quality-gates/spec.md` (lines 1107, 1275); run twice from `ci.yml` (lines 918 and 1620) | in repo, covered |
| `ci.yml` size | 2974 lines now (card said ~2775); 72 at creation (2026-06-19), 1303 on 2026-11-01, 2218 on 2026-12-01: +756 lines in the last 16 days | in repo |
| Growth "x1,179" | no matching figure found in the repo; from 72 to 2974 lines it is x41 | not verifiable here |
| `hcloud-runner.yml` wait | `pc_end = JOB_T0 + 120` and a `sleep 10` loop: the job waits up to 120 s for the PC runners to register before falling back to Hetzner | in repo |
| macOS starvation in `merge_group` | the matrix runs `ubuntu-latest` + `macos-latest` unless the event is not a push and `changes.macos == 'false'` (`ci.yml` line 702); a merge_group event is not a push, so it skips macOS only when no macOS-relevant file changed | in repo |
| WSL stopgaps | present: `scripts/test-touched.ts` installs bun on the PC's WSL on the fly and rebuilds the git tree in the offload copy (`.offload-manifest` commit) | in repo (present) |
| #3041, #3061 | board draft PRs (`topics/woolen-fin`, `topics/precise-facet`), both closed unmerged on 2026-12-14 | verified with `gh pr view` |

## 3. What to do next (ordered by payoff)

1. Measure the 24 h switch count on the node before and after `queue_known` (command above); this closes section 1.
2. Split `ci.yml` (2974 lines, +34% in 16 days) into reusable workflows: it is the single biggest review and merge-conflict surface.
3. Shorten or make adaptive the 120 s wait in `hcloud-runner.yml` (e.g. stop as soon as `PC_WANT` runners are counted, already true; the cost is only when they never arrive).
4. Decide whether `merge_group` should always run macOS: today a hungry macOS queue delays the merge queue only for macOS-relevant diffs.
