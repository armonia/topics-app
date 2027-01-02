### Requirement: USAGE-38 — One tree shows what weighs, and stands still while it is read

The Processes view, the panel of a card at work and a chat's context panel SHALL show the consumption with one component, `ConsumptionTree`, which takes a node of `GET /api/usage/consumption/tree` and draws its branch: name, state, time (against the estimate where the work has one), CPU, memory and share of the weekly quota, never money. A value the server did not measure SHALL be blank, a memory of zero included. When the memory of the rows goes past the total by a hundredth, the view SHALL say by how much; the CPU arrives already within its total. The commands of a row SHALL NOT cover a number, and Stop SHALL be read as a word. A hint SHALL appear only over a text that is cut or to add something. The heaviest row SHALL come first; while the pointer, the keyboard focus or a finger is on the list a new reading SHALL change the figures and SHALL NOT move a row: a row born then enters at the end of its group, one that ended stays without figures, and the order is made again when the reader leaves. In the whole machine, rows under 0.25 points SHALL be gathered into one with their sum, never one that stands in line, nor a session at work, with agents at work or waiting for a person, nor the project that holds one; quota already spent SHALL NOT keep a session at rest out of them. Work left running with no chat SHALL be a row of its project that says so; the services the system keeps running from a project's folder SHALL be a row of that project named «Always-on services», never «No chat» and never named as Topics itself. The row of what is not attributed and the row of the ended commands of no known chat SHALL always be there. Work on other machines SHALL be one row, not summed. The list SHALL be a tree for a keyboard and a screen reader. It SHALL read only while its surface is on screen. In the panel of a card the processor and the memory SHALL have one source, its branch: the processor SHALL be in the tree alone, and the «Memory» line SHALL carry the very figure of the card's row, and be there only while the panel is too narrow for the tree to have its column. The per-session reading counts more (a slice of everything the server runs): it SHALL be shown only with no branch, under a name that says so, and never while the branch is awaited.

#### Scenario: The rows stand still while they are read
- **GIVEN** the pointer on the list
- **WHEN** a reading makes the last chat the heaviest
- **THEN** its figure SHALL change and every row SHALL stay where it was; when the pointer leaves, that chat SHALL be first

#### Scenario: A channel whose agents work elsewhere keeps its row
- **GIVEN** a channel at 0% of CPU with one agent at work
- **THEN** it SHALL have a row of its own that says «1 agent at work», and SHALL NOT be in «Other chats and cards»

#### Scenario: What nobody can claim is written
- **GIVEN** a reading whose rows do not make the machine's total
- **THEN** «Not attributed» SHALL carry the difference, on a row of its own

#### Scenario: Work left running says it has no chat
- **GIVEN** a project whose folder holds a job left detached
- **THEN** the project SHALL have a row «Work left running» with the state «No chat», and no Stop

#### Scenario: A project's always-on service is nobody's leftover
- **GIVEN** a project whose folder holds a service the system keeps running
- **THEN** the project SHALL have a row «Always-on services» with no state and no Stop, and no row for ended commands SHALL be added to it

#### Scenario: The agent's row opens the agent's chat
- **GIVEN** a sub-agent at work under a chat
- **WHEN** Open is pressed on its row
- **THEN** the chat of that sub-agent SHALL open, not the one above it

#### Scenario: One processor figure in the panel of a card
- **GIVEN** the panel of a card at work whose branch has its CPU
- **THEN** its usage SHALL have no processor line, and «Memory» SHALL be there only while the tree has no memory column, with the same figure as the card's row
- **WHEN** the tree has no branch for that card
- **THEN** both lines SHALL be there, named «Topics services included»

#### Scenario: The first look has its CPU at the second reading
- **GIVEN** a server nobody has asked for the tree yet, whose first answer has no CPU
- **WHEN** the view opens
- **THEN** it SHALL say that it is reading and ask again about every second until an answer has its CPU, and the server SHALL answer from a new table instead of the one it keeps for its other readers

#### Scenario: The tree could not be read
- **WHEN** the server answers 500
- **THEN** the view SHALL say so with «Retry», and SHALL NOT say that nothing weighs

#### Scenario: The server is never what a chat left running
- **GIVEN** a server started under the process of a chat, or registered for an instant as that process
- **WHEN** the chat's process is gone and the server still runs
- **THEN** the server and what it runs SHALL NOT be a command of that chat, and its weight SHALL stay shared among the sessions at work
