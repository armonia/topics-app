## ADDED Requirements

### Requirement: MAIL-11 — A rule can deliver a mail into the chat of a topic or Discord thread
A rule SHALL accept the action `chat` with a `topic` (a chat key, or the id of a Discord thread the bridge maps to a topic) and an optional `brief`. When a message matches, the server SHALL deliver one turn into that chat, once per message, with the headers as data and never the body; the `brief` is the owner's instruction from the rule, written outside the data. The action never sends mail. The thread id is resolved to its chat key when the rule is saved, not when a mail arrives, so a later change of the bridge map does not move a saved rule. The id is matched exactly against the thread (or the channel of a channel-only entry), never against a channel that merely contains the thread. A bare Discord id the bridge does not map is refused at save; any other text is kept as the chat key it was given.

#### Scenario: A thread id names the destination
- **WHEN** a rule has the action `chat` with the id of a mapped Discord thread and a brief
- **THEN** the matching mail produces one turn in the chat of that thread's topic, with the headers, the brief, and no body

#### Scenario: The table of client jobs becomes rules
- **WHEN** the table of client jobs is converted
- **THEN** each sender becomes a rule with a `chat` action, switched on or off by the job's active flag
