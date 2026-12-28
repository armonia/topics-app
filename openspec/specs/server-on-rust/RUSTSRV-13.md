### Requirement: RUSTSRV-13 - A Rust server that fails gives way to the previous Rust program

While the server without Bun runs under the production supervisor, a program
SHALL be remembered, with the folder of code it ran on, when it passes its
health check. When a program fails that check, or a threshold of the sentinel,
the newest remembered one that did not fail SHALL take over on its own folder,
with the same state, and Rust SHALL stay selected. From the launch of a program
that ends at once, or never answers, to the previous one answering SHALL take
less than a minute.

A program that never passed SHALL NOT be launched again on any folder, one that
had passed only not on the folder it failed on, until a switch is asked by hand.
The programs and folders of the remembered versions SHALL NOT be removed by the
pruning of releases. A remembered version SHALL be written so that an interrupted
write or install leaves the previous one whole.

A remembered version SHALL be launched only while its folder is there and holds
no migration it did not hold then. A database ahead of the program SHALL NOT
stop it: it applies nothing and removes nothing from the registry. With no
version that can be launched, Bun SHALL be selected; only then.

#### Scenario: the new program ends at once, or hangs
- **GIVEN** a release whose program passed, and a newer release whose program is broken
- **WHEN** the newer one is launched
- **THEN** the program of the older release SHALL answer within a minute, without Bun

#### Scenario: an install is cut halfway
- **WHEN** the file in the place of the new program is truncated
- **THEN** the previous program SHALL be launched

#### Scenario: the folder of the previous version is gone
- **WHEN** the new program fails
- **THEN** Bun SHALL be selected

#### Scenario: the database holds a migration the program does not know
- **GIVEN** a migration applied by a later program
- **WHEN** an earlier program opens the database
- **THEN** it SHALL open it and leave the record of that migration

#### Scenario: a newer release arrives
- **GIVEN** a failed program replaced by the previous one
- **WHEN** a release with another program goes in service
- **THEN** its own program SHALL be launched
