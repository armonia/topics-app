### Requirement: RUSTSRV-31 - A person takes the primary from a computer that is gone

`POST /__daemon/primary-claim` SHALL work on the Rust server as on the Bun one.
It is the only way in: no timer takes the primary. A server that is not the
primary and has a restore command restores the replica, checks the copy,
restarts and serves it at a higher epoch.

Claim, switch, reclaim and release, the wait of
`/api/machines/primary-hold/release` included, SHALL take the person's
signature over that very request: their passkey, or the key of their app as an
administrator installed it (the root anchor of macOS, the administrator copy of
Linux and Windows). A key in the home folder SHALL NOT count, even where nobody
can be asked: an agent writes it. The token of the state file alone SHALL get
403 `person_only`: an agent reads it too. The key and its code SHALL stay
writable during the boot wait.

A node token is a file every process of the user reads, so an epoch above 1
heard from another computer SHALL be taken only with the order the person
signed for that move: the signed request of a claim, a switch or a reclaim,
whose body names the epoch, the computer that takes it and its host name. A
computer SHALL check it with its own key an administrator installed, with the
keys of the person's other computers an administrator listed in `peer-keys`
beside it (the root folder of macOS, `/etc/topics` of Linux), or with their
passkey. This applies to the epoch declared under `/api/nodes/`, to the commit
of a switch and to `stale_primary_epoch`. Without it the call SHALL raise no
epoch, the commit SHALL get 403 `person_only`, the primary SHALL keep writing
and the log SHALL say why. The order SHALL travel with the calls and the answers
that declare the epoch. A command whose body names another move SHALL get
`order_outdated` and change nothing; `POST /__daemon/primary-order` and the
preview say what to sign. A pairing SHALL record epoch 1 only. The lease, where
configured, remains its own authority.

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

A node that knows no primary (paired before pairings carried the computer's
name) SHALL record the one that calls it under `/api/nodes/`, declaring an epoch
and its machine id with a server credential this node gave it. Nothing recorded
is ever replaced this way.

A primary that comes back is held off by the lease, or without it by the boot
wait for its paired nodes. The wait SHALL apply only at epoch 2 or above, after
a switch or a claim: epoch 1 only records who was always the primary. Every
answer under `/api/nodes/` to a paired device SHALL say the epoch and the
primary this server knows. A node that has not answered within a minute SHALL be
taken as off and no longer awaited (`TOPICS_PRIMARY_HOLD_GRACE_MS`); a node that
names another primary or a newer epoch keeps the wait until a person ends it. A
node SHALL answer `stale_primary_epoch` to a call
under `/api/nodes/` that declares an older epoch even when the copy it serves
does not know the caller's credential; the caller steps down only when the
answer comes from a node it paired and carries an order it trusts.

Two servers can share the folder of Topics, each on a database of its own: the server inside the app, or one started by hand. The id a server gives itself SHALL be kept beside its database, and `primary-state.json` SHALL name the database it speaks of: a server SHALL ignore the one that names another. A server that launched a card by itself in the last 24 hours and finds itself a secondary, with no order of the person, no lease and no primary that paired it, SHALL say so in the app (`stoppedBy` in `GET /api/machines/primary-hold`) until it is the primary again.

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

#### Scenario: The node's token in an agent's hands
- **GIVEN** a process holding the token the primary calls its node with
- **WHEN** it declares epoch 999 to the node, or a node answers `stale_primary_epoch` with no order the primary trusts
- **THEN** no epoch moves and the primary keeps writing

#### Scenario: A claim signed on another computer
- **GIVEN** a claim signed with a key the old primary has in `peer-keys`
- **WHEN** the old primary comes back and calls a node that follows the claim
- **THEN** it steps down

#### Scenario: A primary that never moved
- **GIVEN** a server with a paired node and no primary recorded
- **WHEN** it boots
- **THEN** it records itself at epoch 1 and writes at once

#### Scenario: The new primary with its node off
- **GIVEN** a switch that just moved the primary, and a paired node that is off
- **WHEN** the new primary restarts
- **THEN** it writes once the minute of grace is over

#### Scenario: A key an agent wrote
- **GIVEN** a Linux server with no screen and a key in its home folder
- **WHEN** a claim, a switch, a reclaim or a release is signed with that key
- **THEN** it gets 403 `person_only`

#### Scenario: The node that knows no primary
- **GIVEN** a node paired twice without the computer's name
- **WHEN** its primary calls it under `/api/nodes/` declaring its epoch
- **THEN** the node records it and can claim

#### Scenario: The old primary writes while the replica is restored
- **GIVEN** a claim through the lease
- **WHEN** the lease changes before the claim concludes
- **THEN** the restore is thrown away and this server does not restart

#### Scenario: A second server on the same folder
- **GIVEN** a primary, and another server with its own database that used the same folder of Topics
- **WHEN** the primary restarts under a new network name
- **THEN** it is still the primary, and neither server took the primary of the other

#### Scenario: A server that fell silent
- **GIVEN** a server that launched a card two hours ago
- **WHEN** it boots as a secondary that nobody ordered
- **THEN** the app names the computer it takes for the primary, and says that nothing starts here
