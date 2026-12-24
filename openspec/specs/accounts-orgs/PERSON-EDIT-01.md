### Requirement: PERSON-EDIT-01 - A person's name and email are theirs or the server owner's to change

`PATCH /api/auth/people/:id` SHALL change the name and email only when the person asking is that person or an owner of this installation. Anyone else SHALL get 403 `not_server_owner`, and nothing SHALL be written.

#### Scenario: Somebody else's details
- **GIVEN** a person who is not an owner of the installation
- **WHEN** they change another person's name or email
- **THEN** the server SHALL refuse and the row SHALL NOT change

#### Scenario: Their own, or the server owner
- **WHEN** a person changes their own details, or the server owner changes anybody's
- **THEN** the change SHALL be saved
