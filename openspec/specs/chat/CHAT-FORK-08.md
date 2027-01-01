### Requirement: CHAT-FORK-08 — A limited chat gets nothing of the person who owns the installation

The text of a limited chat can be of strangers: a retrospective of guests is
one. A memory recall picks the owner's cards that look like that text, and the
answer could quote them.

#### Scenario: What is left out
- **WHEN** a limited chat (CHAT-FORK-06), empty list included, runs a turn
- **THEN** it SHALL get no memory recall, memory index, memory of the topic, user rules, skills, instruction files of the project nor the words of a `session-start` hook
- **AND** no instructions for the browser, the projects and the switch of topic, whose tools it may not have
- **AND** a list that cannot be read SHALL count as a limited chat

#### Scenario: A sub-agent is not a limited chat
- **WHEN** an ordinary sub-agent, which has a tool policy too, starts
- **THEN** its `session-start` hook SHALL speak as before

#### Scenario: What stays
- **THEN** it SHALL get its own system prompt, goal, attached files and pinned messages, the folder it works in, the language and the shape of a reply
