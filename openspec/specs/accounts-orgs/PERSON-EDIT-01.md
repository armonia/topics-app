### Requirement: PERSON-EDIT-01 — Everybody edits their own name and email, others only the server owner

A person SHALL change their own name and email. Somebody else's SHALL be changed only by the server owner.

#### Scenario: Somebody else's details
- **GIVEN** a person who does not own the server
- **WHEN** they change another person's name or email
- **THEN** the answer is 403 `not_server_owner` and nothing changes
