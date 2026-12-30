### Requirement: RELAY-E2E-17 — A silent address of the meeting point does not keep the machine off it

When one address of the meeting point's name does not open, the machine SHALL
move on to the next within a few seconds, and SHALL try that address after the
others for a while. An answer that refuses the upgrade is the meeting point's own,
and SHALL NOT be asked again to another address.

#### Scenario: the first of two addresses is silent
- **GIVEN** a name with two addresses, where the first drops the SYN or never upgrades
- **WHEN** the machine dials
- **THEN** it SHALL be attached through the second in less than 10 seconds

#### Scenario: the thread is dialled again
- **GIVEN** an address that did not open a moment ago
- **WHEN** the machine dials again
- **THEN** it SHALL try the other addresses first

#### Scenario: the meeting point refuses
- **GIVEN** an address that answers the upgrade with an HTTP refusal
- **WHEN** the machine dials
- **THEN** no other address SHALL be asked for that attempt
