### Requirement: BROWSER-REAP-02 — An idle browser SHALL be reused for longer on macOS

On macOS every start of a full Chrome costs WindowServer Mach ports that come back only at logout.
The browser with no context SHALL therefore stay up for 60 minutes on macOS before the idle reaper
closes it, and for 5 minutes elsewhere.

#### Scenario: a page opened again within the hour

- **GIVEN** a Mac whose headless browser has had no context for 20 minutes
- **WHEN** a pane asks for a new context
- **THEN** it SHALL be built in the running process, with no new browser started
