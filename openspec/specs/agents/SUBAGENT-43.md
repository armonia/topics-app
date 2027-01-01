### Requirement: SUBAGENT-43 — A message to a sub-agent that waits for a place is answered at once
When `send_to_agent` reaches a sub-agent on the Topics engine and the machine ceiling on turns has no place, the call SHALL answer ok at once, saying that the message is in line and starts by itself, without waiting for the place. The message SHALL go out exactly once when a place frees. A refusal that comes after that answer SHALL reach the parent as the result of the child's turn. A refusal known without waiting (a child still working, a child with no chat) SHALL still be the answer of the call.

#### Scenario: The ceiling is full when the parent writes
- **GIVEN** a finished sub-agent and a machine with no free place for a turn
- **WHEN** its parent sends it a message
- **THEN** the call answers ok at once, marked as queued
- **AND** a second send is refused with a 409
- **AND** when a place frees the message is sent once, and the parent gets one result for it
