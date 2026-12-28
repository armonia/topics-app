### Requirement: BROWSER-SIGNATURE-01 — A page gets the version of itself it keeps for current browsers

A browser pane on macOS SHALL sign every request like the Safari of the system it
runs on, from the first one, with the version read from the system and never
written in the code. A window opened by the page SHALL sign the same way and keep
its opener. Removing an emulated device SHALL go back to that signature.

#### Scenario: a site that serves an older page to unknown browsers
- **GIVEN** a new browser pane on macOS
- **WHEN** it asks a site for its first page
- **THEN** the request SHALL carry `Version/<Safari's version> Safari/<build>`

#### Scenario: a sign-in window
- **GIVEN** a page in a pane that opens a sign-in window
- **WHEN** that window loads and hands its answer to the page
- **THEN** its request SHALL carry the same signature
- **AND** the page SHALL receive the answer

#### Scenario: back from an emulated device
- **GIVEN** a pane emulating a phone
- **WHEN** the person goes back to the desktop size
- **THEN** the next load SHALL carry the signature of the first
