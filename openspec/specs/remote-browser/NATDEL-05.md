### Requirement: NATDEL-05 — A dropped native pane SHALL be waited for, and the agent SHALL be told

A native executor withdrawn without having been closed on purpose (application
pings unanswered, stale or broken socket) SHALL be remembered as dropped. The
next browser tool call on that context SHALL wait up to 20 seconds for it to
register again and SHALL then run on it, carrying a `pane_note` that says so. A
read-only call that was in flight when the pane dropped SHALL be run again on
the returned pane. A call that acts on the page SHALL NOT be run again: its
error SHALL say that the action may or may not have happened. When the pane does
not come back in time the call SHALL run on the server fallback with a
`pane_note` saying page state may be lost, and later calls SHALL NOT wait again.
A pane closed on purpose SHALL NOT be waited for.

#### Scenario: the pane drops between two commands
- **GIVEN** a native pane that dropped and registers again a moment later
- **WHEN** the agent sends a click, an eval or a screenshot
- **THEN** the call succeeds on the native pane and says the pane reconnected

#### Scenario: the pane drops while a click is in flight
- **GIVEN** a click sent to the native pane
- **WHEN** the pane drops before answering
- **THEN** the click is not sent twice, the error says it may have run, and the following call succeeds
