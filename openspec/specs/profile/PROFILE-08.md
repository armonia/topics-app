### Requirement: PROFILE-08 — A profile that could not be read says why

When the read of the person's own profile fails, the profile page SHALL say that it could not read it, the reason the server gave, and offer «Retry», which reads again. The privacy switches, the friends, the followers and the followed, and the page of another person SHALL do the same with their own read, and «nobody» SHALL be said only of a list that was read. «This profile is not available» SHALL be said only when the read came back without the person, or the server answered that they are not there.

#### Scenario: the server refuses
- **WHEN** the list of people answers 500 with a reason
- **THEN** the page shows the reason and «Retry»

#### Scenario: retry
- **WHEN** «Retry» is pressed and the read succeeds
- **THEN** the error is gone and the page shows what was read

#### Scenario: the followers are slow, then refused
- **WHEN** the list of followers is on its way, and then answers 500
- **THEN** its panel says that it is reading, then that it could not read, with «Retry», and never that nobody follows

#### Scenario: a list another person keeps to themselves
- **WHEN** the server answers 403 to the followers of another person
- **THEN** the panel says that they do not publish it, which it does not say of a list that is only empty
