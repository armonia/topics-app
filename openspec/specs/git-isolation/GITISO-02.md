### Requirement: GITISO-02 — A chat always gets its checkout back, and no checkout is put inside another

When the folder of a chat's own checkout holds something that is not a checkout, the system SHALL free the path without deleting anything and make the checkout there. A chat checkout found inside it SHALL go back to its own folder, or beside it when that exists again, with its uncommitted work. The system SHALL NOT move a checkout onto an existing folder.

#### Scenario: A retired agent is resumed and its folder holds another checkout with unsaved work
- **GIVEN** the folder has no `.git`, a stray file and a checkout with uncommitted changes inside
- **WHEN** the agent is resumed
- **THEN** the turn gets a checkout at its usual path
- **AND** the nested checkout is in its own folder with the same changes, and the stray file is kept aside

#### Scenario: The folder is empty and another checkout is idle
- **WHEN** the chat starts a turn
- **THEN** its path is a checkout and no checkout sits inside it
