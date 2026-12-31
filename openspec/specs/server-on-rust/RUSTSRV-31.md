### Requirement: RUSTSRV-31 - A person takes the primary from a computer that is gone

`POST /__daemon/primary-claim` SHALL work on the Rust server as on the Bun one.
It is the only way in: no timer takes the primary. A server that is not the
primary and has a restore command restores the replica, checks the copy,
restarts and serves it at a higher epoch.

Without `force` it SHALL be refused unless the primary was heard from since this
server started and has now been silent for ten minutes. With the lease it SHALL
also wait until the lease stayed unchanged for its whole window, and SHALL keep
the restore only if the done state of the lease lands. A refused or failed claim
SHALL leave nothing staged.

The answer and the server log SHALL say `newestWrite`, the newest message or
card in the copy: what the gone computer wrote after it is lost. Its database
on this server is set aside, not deleted.

A primary that comes back is held off by the lease, or without it by the boot
wait for its paired nodes, which needs an epoch above zero. A primary that never
moved and runs without the lease has neither: it must be checked dead before the
claim.

#### Scenario: The primary may be alive
- **GIVEN** a secondary that never heard from its primary, or heard from it less than ten minutes ago
- **WHEN** a claim without `force` is asked
- **THEN** it is refused and nothing changes

#### Scenario: The claim goes through
- **GIVEN** a secondary with a restore command
- **WHEN** a claim is asked with `force`
- **THEN** it restarts as the primary at the next epoch with the data of the replica
- **AND** a call declaring the old epoch is not adopted

#### Scenario: The old primary writes while the replica is restored
- **GIVEN** a claim through the lease
- **WHEN** the lease changes before the claim concludes
- **THEN** the restore is thrown away and this server does not restart
