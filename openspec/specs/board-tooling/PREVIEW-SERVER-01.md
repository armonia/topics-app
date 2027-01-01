### Requirement: PREVIEW-SERVER-01 — A card that changes the server still has its preview

A preview SHALL run the program built from the sources of its checkout when this computer has it.
Otherwise it SHALL run the newest program this computer has, say so in its output, and SHALL NOT
compile. A test server SHALL never take that way out: a program built from other sources proves nothing.

#### Scenario: nobody built the server of this checkout here
- **WHEN** a preview starts and this computer has only the program of other sources
- **THEN** the preview runs that program and its output says it is not the one of the checkout

#### Scenario: the same checkout under test
- **WHEN** a test server starts and this computer has only the program of other sources
- **THEN** it builds its own, or fails
