### Requirement: NATDEL-05 — A dropped native pane SHALL be waited for, and the agent SHALL be told

A native executor withdrawn without having been closed on purpose (application
pings unanswered, stale or broken socket) SHALL be remembered as dropped. The
next browser tool call on that context, also when it names it with an explicit
`contextId`, SHALL wait for it to register again (35 seconds by default, under
the 45 seconds of the calling request) and SHALL then run on it. Every call that
waited SHALL carry a `pane_note` that says so. A stopped request SHALL end its
wait and SHALL NOT send anything to the returned pane: the engine's Stop SHALL
abort the browser request itself. A read-only call that was
in flight when the pane dropped SHALL be run again on the returned pane. A call
that acts on the page SHALL NOT be run again: its error SHALL say that the action
may or may not have happened. When the pane does not come back in time, an action
SHALL be refused with an error, on every later call too, until the pane registers
again or a page is opened there on purpose; a read MAY run on the server fallback
with a `pane_note` saying it is another page. A pane closed on purpose SHALL NOT
be waited for. An op that times out without the pane dropping is outside this
requirement: a second 30 second attempt cannot fit in the calling request.

#### Scenario: the pane drops between two commands
- **GIVEN** a native pane that dropped and registers again a moment later
- **WHEN** the agent sends a click, an eval or a screenshot
- **THEN** the call succeeds on the native pane and says the pane reconnected

#### Scenario: the pane drops while a click is in flight
- **GIVEN** a click sent to the native pane
- **WHEN** the pane drops before answering
- **THEN** the click is not sent twice, the error says it may have run, and the following call succeeds

#### Scenario: the request is stopped during the wait
- **GIVEN** a click waiting for a dropped pane
- **WHEN** the request is stopped and the pane registers again
- **THEN** nothing is sent to it

#### Scenario: the pane does not come back
- **GIVEN** a dropped pane that stayed away past the wait
- **WHEN** the agent sends a click
- **THEN** it is refused and the server's headless page is not touched
