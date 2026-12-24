### Requirement: ORG-OWNER-01 — Only an owner gives or takes the owner role

In an organization, only an owner SHALL give the owner role or take it away, including by removing an owner or bringing a removed one back. An organization SHALL NOT be left without an owner.

#### Scenario: An admin reaches for the owner role
- **GIVEN** an admin of an organization that has an owner
- **WHEN** the admin makes themselves owner, or demotes, removes or restores an owner
- **THEN** the answer is 403 `not_org_owner` and no role changes

#### Scenario: The last owner leaves
- **GIVEN** an organization with one owner
- **WHEN** that owner removes themselves
- **THEN** the answer is 400 `last_owner`
