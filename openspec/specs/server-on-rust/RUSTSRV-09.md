### Requirement: RUSTSRV-09 - The Rust server refuses a checkout newer than its binary

The server without Bun SHALL refuse to start, before it takes its lock or opens
the database, when the checkout holds a migration its binary does not embed, and
SHALL name the files.

#### Scenario: the checkout has one migration more
- **GIVEN** a binary built before a migration of the checkout
- **WHEN** the server without Bun starts there
- **THEN** it SHALL exit with an error naming the file and SHALL NOT open the database
