### Requirement: CHAT-FORK-06 — A branch can be born with a limited list of tools

`POST /api/topics/:id/fork` SHALL accept `tools`, a non-empty list of names. The
branch uses only those, for its whole life, and never sub-agents, whatever the
list says: a child would not be held to it. The list is in `forkedFrom.tools`,
so whoever asked can check it was taken. A branch without it works as always.

#### Scenario: Only the listed tools
- **GIVEN** a chat on the native engine forked with `tools`
- **WHEN** the branch runs a turn
- **THEN** the turn host SHALL offer only those tools and SHALL refuse a call to any other
- **AND** the sub-agent routes SHALL answer 403 to it
- **AND** a fork of the branch SHALL be refused with 409 `limited_fork`

#### Scenario: A runtime that cannot hold the list
- **WHEN** `tools` is asked for a chat on another runtime
- **THEN** the answer SHALL be 409 `fork_unsupported`, with nothing written
