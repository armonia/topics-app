# connections Specification

## Purpose
One registry of the accesses the system depends on, checked and renewed by the system before they expire, so a person is only called for what only a person can give (card 3f468723).

## Requirements

### Requirement: CONN-01 — A failing check renews once and then calls the person

A connection whose check command fails SHALL go to «expired» and its renewal command SHALL run once in that round. A renewal that fixes the check SHALL return it to valid and close the alert by itself. A check still failing in two consecutive rounds SHALL go to «needs-person», the only state that calls a person.

#### Scenario: Failing check
- **GIVEN** a connection whose check exits non-zero and whose renewal fails
- **WHEN** a round runs
- **THEN** the row SHALL be «expired» and the renewal SHALL have run once

#### Scenario: Recovery
- **GIVEN** a connection in «needs-person»
- **WHEN** a round finds the check passing after the renewal
- **THEN** the row SHALL be valid with no failed rounds

### Requirement: CONN-02 — Renewal ahead of time, at least daily

A valid connection expiring within 24 hours, or not renewed for 24 hours, SHALL be renewed in the round even though nothing failed.

#### Scenario: Expires within 24 hours
- **GIVEN** a check that reports an expiry in one hour
- **WHEN** a round runs
- **THEN** the renewal SHALL run once and the new expiry SHALL be stored

### Requirement: CONN-03 — The Access section lists the registry

Settings SHALL offer an «Accessi» section listing each connection with its state, the time of its last check and a «Rinnova» button.

#### Scenario: The list
- **GIVEN** two registered connections
- **WHEN** the section opens
- **THEN** each row SHALL show its state and its last check time
