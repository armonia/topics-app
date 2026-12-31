### Requirement: RUSTSRV-31 - A person takes the primary from a computer that is gone

`POST /__daemon/primary-claim` SHALL work on the Rust server as on the Bun one.
It is the only way in: no timer takes the primary. A server that is not the
primary and has a restore command restores the replica, checks the copy,
restarts and serves it at a higher epoch.

Claim, switch, reclaim and release, the wait of
`/api/machines/primary-hold/release` included, SHALL take the person's
signature over that very request (the key of their app, or their passkey). The
token of the state file alone SHALL get 403 `person_only`: an agent reads it
too. The key and its code SHALL stay writable during the boot wait.

`POST /__daemon/primary-claim-preview` SHALL restore the replica aside, say
`newestWrite`, the age of the copy and what is not in it (attachments,
transcripts, node tokens), throw the restore away and change nothing. The tray
SHALL show this before the person confirms.

Without `force` a claim SHALL be refused unless the primary was heard from since
this server started and has now been silent for ten minutes, and SHALL refuse a
copy whose newest write is older than a day or unknown (`stale_copy`). With the
lease it SHALL also wait until the lease stayed unchanged for its whole window,
and SHALL keep the restore only if the done state of the lease lands. A refused
or failed claim SHALL leave nothing staged.

The answer and the server log SHALL say `newestWrite`, the newest message or
card in the copy: what the gone computer wrote after it is lost. Its database
on this server is set aside, not deleted.

Without the lease every primary SHALL have an epoch above zero. It is recorded
when a node is paired, on both computers, and at the first boot for the pairings
made before: a server with paired nodes and no primary of its own records
itself, a node records the server that paired it. A computer paired both ways
records nothing and says so in the log: there a primary that comes back is not
held off.

A primary that comes back is held off by the lease, or without it by the boot
wait for its paired nodes. A node SHALL answer `stale_primary_epoch` to a call
under `/api/nodes/` that declares an older epoch even when the copy it serves
does not know the caller's credential; the caller steps down only when the
answer comes from a node it paired.

#### Scenario: The primary may be alive
- **GIVEN** a secondary that never heard from its primary, or heard from it less than ten minutes ago
- **WHEN** a claim without `force` is asked
- **THEN** it is refused and nothing changes

#### Scenario: The claim goes through
- **GIVEN** a secondary with a restore command
- **WHEN** the person signs a claim with `force`
- **THEN** it restarts as the primary at the next epoch with the data of the replica
- **AND** a call declaring the old epoch is not adopted

#### Scenario: Nobody signed
- **GIVEN** a process of this computer holding the token of the state file
- **WHEN** it asks for a claim, a switch, a reclaim or a release
- **THEN** it gets 403 `person_only` and nothing changes

#### Scenario: The replaced primary was only cut off
- **GIVEN** a claim whose replica has no row for the credential of the old primary
- **WHEN** the old primary calls at its old epoch
- **THEN** it is answered 409 `stale_primary_epoch`

#### Scenario: A primary that never moved
- **GIVEN** a server with a paired node and no primary recorded
- **WHEN** it boots
- **THEN** it records itself at epoch 1 and writes nothing until its nodes confirm

#### Scenario: The old primary writes while the replica is restored
- **GIVEN** a claim through the lease
- **WHEN** the lease changes before the claim concludes
- **THEN** the restore is thrown away and this server does not restart
