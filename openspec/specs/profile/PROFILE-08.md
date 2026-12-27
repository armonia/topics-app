### Requirement: PROFILE-08 — A profile that could not be read says why

When the read of the person's own profile fails, the profile page SHALL say that it could not read it, the reason the server gave, and offer «Retry», which reads again. The privacy switches SHALL do the same with their own read. «This profile is not available» SHALL be said only when the read came back without the person.

#### Scenario: the server refuses
- **WHEN** the list of people answers 500 with a reason
- **THEN** the page shows the reason and «Retry»

#### Scenario: retry
- **WHEN** «Retry» is pressed and the read succeeds
- **THEN** the error is gone and the page shows what was read
