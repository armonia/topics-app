### Requirement: SUBAGENT-42 — A child this machine cannot start leaves for a node, and the answer says where it is

When a `spawn_agent` call that names no `machine` cannot start on this computer now (the turn ceiling is full or has a line, the computer being too hot included; the board cap or the machine budget; the memory floor), the child SHALL start on a paired node with a free seat, unless its mandate names files, ports or apps of this computer. Only the mandate is asked: the working directory does not keep it here. A path inside that directory, written in full, with `~` or with `$HOME`, does not keep it here when the copy the node gets holds that file (committed or new and not ignored; with `isolation: "worktree"`, on origin's default branch); a path the copy does not hold does, such as a file left out of git like the live database, and so does any other path of this computer. Of the browser words, one a prohibition governs ("Nessun browser", "never run playwright") SHALL NOT keep the child here. Playwright and headless browser work SHALL NOT keep it here either, but it SHALL start only on a node that reports Playwright's own browsers (`tool:playwright-browsers`: a Chromium and a WebKit in Playwright's cache), and SHALL stay here when none does. The browser pane (`browser_*`, `open_browser_pane`, `request_login`), a signed-in session, Safari and Chrome SHALL keep it here, and so SHALL a word whose prohibition is in doubt. The text sent to a node SHALL cite the working directory's files as relative paths. The `spawn_agent` description and the card kickoff SHALL say to cite the repository's files as relative paths, and why. A native child already in line SHALL move the same way once a node has a free seat: its task starts there, its row becomes a node child's, it leaves the line and opens no turn here. A child asked with `machine: "local"` SHALL never move. With `isolation: "worktree"` the node's checkout SHALL be born from origin's default branch, with no snapshot of the parent's work; its branch SHALL come back, be adopted and be published on origin, and a child that committed nothing SHALL end as completed with no branch. The spawn answer SHALL say where the child started (`machine`) and, when it waits, what for (`waiting`).

#### Scenario: Too hot here, a node free
- **GIVEN** a computer too hot for another turn and a paired node with a free seat
- **WHEN** a child is spawned with a mandate that names nothing of this computer
- **THEN** it starts on the node and the answer names the node

#### Scenario: The mandate names a service of this computer
- **GIVEN** the same hot computer and a mandate that names 127.0.0.1
- **WHEN** the child is spawned
- **THEN** it waits its turn here and the answer says what it waits for and why it did not move

#### Scenario: The mandate cites a versioned file by its absolute path
- **GIVEN** the same hot computer and a mandate that cites, in full, a committed file inside the working directory
- **WHEN** the child is spawned
- **THEN** it starts on the node and the mandate it gets cites that file as a relative path

#### Scenario: The mandate names an ignored file of the checkout
- **GIVEN** the same hot computer and a mandate that cites `~/…/data/topics.db`, ignored by git, inside the working directory
- **WHEN** the child is spawned
- **THEN** it stays here

#### Scenario: A browser forbidden by the mandate
- **GIVEN** the same hot computer and a mandate that says "Mai playwright sul Mac"
- **WHEN** the child is spawned
- **THEN** it starts on the node

#### Scenario: Headless Playwright needs the node's browsers
- **GIVEN** the same hot computer and a mandate that asks for Playwright headless
- **WHEN** the child is spawned
- **THEN** it starts on a node that reports Playwright's browsers, and stays here when no node does

#### Scenario: The browser pane of this computer
- **GIVEN** the same hot computer and a mandate that says to open the panel with `open_browser_pane`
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
