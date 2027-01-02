### Requirement: SUBAGENT-44 — A sub-agent in a terminal does not outlive its parent
A sub-agent in a terminal whose parent is a chat SHALL be closed within seconds once that chat is archived or deleted, or once the card the chat works for has no agent any more (delivered, closed or archived). It SHALL be closed by the id of its own terminal, never by looking for processes, and its end SHALL be reported as `swept`. While the parent chat has a turn open its children SHALL stay. Nothing SHALL be closed before the terminals of the boot have been compared with the ones still alive.

#### Scenario: The chat is archived while its sub-agent runs
- **GIVEN** a chat with a sub-agent in a terminal
- **WHEN** the chat is archived
- **THEN** the sub-agent is closed at the next round
- **AND** the sub-agents of the other chats, and the terminals a person opened, stay

#### Scenario: A delivered card a person is talking to
- **GIVEN** a card in review whose chat has a turn open
- **THEN** the sub-agent of that chat stays until the turn ends
