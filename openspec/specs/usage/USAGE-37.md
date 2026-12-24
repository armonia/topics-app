### Requirement: USAGE-37 — The machine's load is read as a tree that adds up to the machine's total

`GET /api/usage/consumption/tree` SHALL answer the machine as a tree: machine, Topics and the rest, project, session (card, chat, channel, terminal), sub-agent, command, process. Every level under the root SHALL be the sum of its children; the root SHALL be the machine's measured total, and what no process accounts for SHALL be a row of its own, never spread over the others. CPU SHALL be measured over one window, a process that started and ended inside it being billed to whoever reaped it, and a process a chat left detached (`nohup`, `setsid`) SHALL stay on that chat's account. Work on another machine SHALL be marked and not added. The tree SHALL be computed only when somebody asks, once for all readers, and `?session=` SHALL answer that session's branch alone.

#### Scenario: The rows make the total
- **GIVEN** a machine at a measured load with sessions, programs outside Topics and ended processes
- **WHEN** the tree is read a second time
- **THEN** the root SHALL equal Topics plus the rest plus the unattributed row, and every row below SHALL equal the sum of its children
