### Requirement: PRESENCE-COUNTS-01 - The first-frame copy of the presence counts SHALL be written only when a count changes

The client keeps a local copy of the presence counts for the first frame of the next load. It SHALL NOT rewrite that copy when only the age of the server's sample differs: the desktop WebView appends every write to a journal it does not empty while the app runs.

#### Scenario: a poll that says the same thing
- **GIVEN** a copy written by the last poll
- **WHEN** the next poll answers the same counts with a different sample age
- **THEN** nothing SHALL be written

#### Scenario: a count changed
- **GIVEN** a copy written by the last poll
- **WHEN** the next poll answers a different number of working sessions
- **THEN** the copy SHALL be rewritten
