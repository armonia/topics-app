### Requirement: PANELOAD-09 — «Nothing» is said only of data that was read

A view that lists what it reads SHALL tell three states apart: reading, not read, and empty. While a source is on its way it SHALL say that it is reading. When a source failed it SHALL say so, with «Retry», which asks again the sources that failed. The sentence that says there is nothing SHALL appear only once every source behind the box was read. Rows already on screen SHALL stay when a source fails or is still on its way, with a line that says so. This holds for «Now», the automations, the boxes of Consumi, the accounts and the features.

#### Scenario: a slow read
- **WHEN** «Now», the automations or Consumi open and the answer has not arrived
- **THEN** the box says it is reading, and never that nothing waits, nobody works or no project consumed

#### Scenario: a read that fails
- **WHEN** the server answers 500
- **THEN** the box says it could not read, with «Retry», and no sentence says it is empty

#### Scenario: nothing for real
- **WHEN** «Retry» is pressed and every source answers with no rows
- **THEN** the box says there is nothing
