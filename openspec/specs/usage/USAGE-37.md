### Requirement: USAGE-37 — The machine's load is read as a tree that adds up to the machine's total

`GET /api/usage/consumption/tree` SHALL answer the machine as a tree: machine, Topics and the rest, project, session (card, chat, channel, terminal), sub-agent, command, process. Every level under the root SHALL be the sum of its children; the root SHALL be the machine's measured total, and what no process accounts for SHALL be a row of its own, never spread over the others. CPU SHALL be measured over one window, a process that started and ended inside it being billed to whoever reaped it, and a process a chat left detached (`nohup`, `setsid`) SHALL stay on that chat's account. Work on another machine SHALL be marked and not added. The tree SHALL be computed only when somebody asks, once for all readers, and `?session=` SHALL answer that session's branch alone.

#### Scenario: The rows make the total
- **GIVEN** a machine at a measured load with sessions, programs outside Topics and ended processes
- **WHEN** the tree is read a second time
- **THEN** the root SHALL equal Topics plus the rest plus the unattributed row, and every row below SHALL equal the sum of its children

#### Scenario: Work with no chat process still has a name
- **GIVEN** a chat command that has already ended, a card's review check, an automation and a job left detached in a project's folder
- **WHEN** the tree is read
- **THEN** each SHALL be on its own session, card, automation or project row, and SHALL NOT also be counted on the process that reaped it

#### Scenario: A supervised service is not work left behind
- **GIVEN** a service the system keeps running and a job left detached, both in one project's folder
- **WHEN** the tree is read
- **THEN** the service and its children SHALL be on the project's service row, and only the other SHALL be on its detached row

#### Scenario: A shared engine is sliced, what it runs is not
- **GIVEN** two chats sharing the server, one command running under it
- **WHEN** the tree is read
- **THEN** each chat SHALL get its slice of the engine process alone, and the command SHALL keep its own row

#### Scenario: A card waiting for another machine
- **GIVEN** a card in the queue waiting for a node
- **WHEN** the tree is read
- **THEN** its row SHALL read queued with the reason `node`

#### Scenario: Nothing to explain the residue with
- **GIVEN** a machine that cannot say what ended processes used
- **WHEN** the tree is read
- **THEN** the unattributed row SHALL carry no sub-rows

#### Scenario: The rows never claim more than the machine did
- **GIVEN** a process ending while the table is read, or an orphan reaped with its whole lifetime by an adopter above its parent
- **WHEN** the tree is read
- **THEN** its CPU SHALL be counted once and only for the window, the rows SHALL NOT add up past the measured total, and `overPct` SHALL say by how much the raw readings did

#### Scenario: A command line carries a secret
- **GIVEN** a command started with a token option, an environment assignment or a password inside an address
- **WHEN** its row is shown
- **THEN** the secret value SHALL be masked and the rest of the command SHALL stay readable

#### Scenario: One chat, one share of the week
- **GIVEN** a chat whose messages each show their share of the week
- **WHEN** its row is read in the tree
- **THEN** the row's share SHALL be the sum of those same message shares over the last 24 hours

