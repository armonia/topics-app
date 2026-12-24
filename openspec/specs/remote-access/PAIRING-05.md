### Requirement: PAIRING-05 - A pairing request is approved once, for a person that exists

A pairing request SHALL be approved at most once: a second approval SHALL be refused and SHALL NOT create a device. An approval naming a `personId` that is unknown or deleted SHALL be refused, SHALL NOT create a device, and SHALL leave the request open.

#### Scenario: Approved twice
- **GIVEN** a pending request
- **WHEN** two approvals arrive
- **THEN** exactly one device SHALL exist

#### Scenario: A person that does not exist
- **GIVEN** a pending request
- **WHEN** it is approved with a `personId` that is unknown or deleted
- **THEN** the server SHALL refuse, and the same request SHALL still be approvable
