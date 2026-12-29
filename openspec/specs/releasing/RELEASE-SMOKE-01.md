### Requirement: RELEASE-SMOKE-01 — The sidecar smoke exits with its verdict, not with its cleanup

The exit status of `scripts/build-server-sidecar.sh smoke` SHALL be the one of its
checks. Stopping the binary and removing the temporary folder SHALL never turn a
passed smoke into a failed one: the removal SHALL be retried for a few seconds,
and a folder still locked then SHALL be left behind and named on stderr.

On Windows the executable stays locked for a moment after its process is gone:
on 18/12 the smoke of PR #4385 printed `[smoke] OK` and then exited 1 on
`rm: … Device or resource busy`.

#### Scenario: the executable is still locked at cleanup
- **GIVEN** a smoke that printed `[smoke] OK` and a temporary folder that cannot be removed yet
- **WHEN** the cleanup runs
- **THEN** the removal SHALL be retried and the exit status SHALL be 0

#### Scenario: a failed smoke stays failed
- **GIVEN** a smoke whose checks fail
- **WHEN** the cleanup cannot remove the temporary folder
- **THEN** the exit status SHALL still be 1
