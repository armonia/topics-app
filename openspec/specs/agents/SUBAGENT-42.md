### Requirement: SUBAGENT-42 — A child this machine cannot start leaves for a node, and the answer says where it is

When a `spawn_agent` call that names no `machine` cannot start on this computer now (the turn ceiling is full or has a line, the computer being too hot included; the board cap or the machine budget; the memory floor), the child SHALL start on a paired node with a free seat, unless its mandate names files, ports or apps of this computer. Only the mandate is asked, as it was written: the working directory does not keep it here, but a path of this computer named in the mandate does, one inside that directory included (a file left out of git, such as the live database, is not in the node's copy). A path inside that directory that names nothing of this computer is sent as a relative one. A native child already in line SHALL move the same way once a node has a free seat: its task starts there, its row becomes a node child's, it leaves the line and opens no turn here. A child asked with `machine: "local"` SHALL never move. With `isolation: "worktree"` the node's checkout SHALL be born from origin's default branch, with no snapshot of the parent's work; its branch SHALL come back, be adopted and be published on origin, and a child that committed nothing SHALL end as completed with no branch. The spawn answer SHALL say where the child started (`machine`) and, when it waits, what for (`waiting`).

#### Scenario: Too hot here, a node free
- **GIVEN** a computer too hot for another turn and a paired node with a free seat
- **WHEN** a child is spawned with a mandate that names nothing of this computer
- **THEN** it starts on the node and the answer names the node

#### Scenario: The mandate names a service of this computer
- **GIVEN** the same hot computer and a mandate that names 127.0.0.1
- **WHEN** the child is spawned
- **THEN** it waits its turn here and the answer says what it waits for and why it did not move

#### Scenario: The mandate names a file of the checkout under the home folder
- **GIVEN** the same hot computer and a mandate that cites `~/…/data/topics.db` inside the working directory
- **WHEN** the child is spawned
- **THEN** it stays here

#### Scenario: A child already in line
- **GIVEN** a child waiting its turn because no node had a seat
- **WHEN** a node gets a free seat
- **THEN** the child runs there and no turn of it opens here

#### Scenario: An isolated child on a node
- **GIVEN** `isolation: "worktree"` and `machine: "node"`
- **WHEN** the node delivers
- **THEN** the child's branch is on origin
