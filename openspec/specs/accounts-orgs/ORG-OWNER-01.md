### Requirement: ORG-OWNER-01 — The owner role of an organization belongs to its owners

Giving or removing the owner role, restoring a removed owner and deleting an organization that has an owner SHALL take an owner of it. An organization SHALL keep at least one owner while it exists.

#### Scenario: An admin and the owner role
- **GIVEN** an admin of an organization that has an owner
- **WHEN** the admin changes who is owner, or deletes the organization
- **THEN** the answer is 403 `not_org_owner` and nothing changes

#### Scenario: The only owner
- **GIVEN** an organization with one owner
- **WHEN** that owner removes themselves
- **THEN** the answer is 400 `last_owner`
