### Requirement: ORG-ROLE-01 - Only an owner gives or takes the owner role, and an organization keeps one

The `owner` role of an organization SHALL be given or taken away only by an `owner` of that organization: by changing a role, by removing a member who holds it, or by bringing back a removed one. An `admin` asking for it SHALL get 403 `not_org_owner`. The last live owner SHALL NOT be demoted or removed (400 `last_owner`).

#### Scenario: An admin tries to take the owner role
- **GIVEN** an organization with one owner and one admin
- **WHEN** the admin promotes themselves, demotes or removes the owner
- **THEN** the server SHALL refuse with `not_org_owner` and the roles SHALL NOT change

#### Scenario: The last owner
- **GIVEN** an organization with a single owner
- **WHEN** that owner is demoted or removed
- **THEN** the server SHALL refuse with `last_owner`
