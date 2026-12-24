### Requirement: RELEASE-10 — An index on a large table is not built on a cold database at boot

Before `release.sh switch` asks the server to restart, when a migration of the release not
yet applied creates an index on a large table, another process SHALL read the
database from start to end, writing nothing, while the old server still serves,
also when `current` already points at the release. A read that fails SHALL NOT stop the release. With no such migration nothing
SHALL be read.

On 24/12/2026 the indexes of the person stats held the boot up to 77 s on a cold
copy, and 4.5 s after another process had read the table.

#### Scenario: a pending index on a large table
- **WHEN** the release is switched to
- **THEN** the database SHALL be read before the restart is asked for

#### Scenario: `current` already moved by an older release.sh
- **WHEN** the release is switched to again
- **THEN** the database SHALL still be read before the restart

#### Scenario: a small table, or nothing pending
- **WHEN** the release is switched to
- **THEN** nothing SHALL be read

#### Scenario: the read fails
- **WHEN** the reader exits with an error
- **THEN** the switch SHALL go on and say so in the log
