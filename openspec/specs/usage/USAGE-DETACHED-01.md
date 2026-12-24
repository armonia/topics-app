### Requirement: USAGE-DETACHED-01 — A process a chat left detached stays on its account

A process started by a chat and detached from its parent (`nohup`, `&`, `setsid`) SHALL be billed to that chat, with its children: named by `TOPICS_SESSION_KEY` in its environment, or by an earlier reading that billed it to the chat.

#### Scenario: an orphan that names its chat
- **GIVEN** a process whose parent exited and whose environment names a chat
- **WHEN** the consumption is read
- **THEN** it and its children SHALL be billed to that chat
