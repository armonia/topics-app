### Requirement: OPENQ-11 - A chat's questions are counted on its row, once

The row of a chat with questions for the person SHALL say how many. When the chat waits, its amber sign (LAYOUT-47) SHALL carry the number, one being the sign alone, and its second line SHALL say what is asked. While its agent goes on working, the questions SHALL be the first segment of the row's capsule, the only one with a colour. Never both. The number SHALL be the one of the deck above the composer: the pinned questions plus the one that stops the agent, read from the list the bell shows. With no question there SHALL be neither. A question that comes or goes SHALL NOT change the height of a row that has its two lines, nor move the start of its name.

An open project's number says rows, not questions (LAYOUT-47). Every open question SHALL be counted exactly once in the column, on the drawn row nearest to its chat: the chat's own row when it is drawn, else the first drawn row above it (the chat it is nested under, its project, the project it is merged into, its group, its section, its tile). A pinned chat whose row is drawn too, as a tile and among its project's rows, SHALL say it on both. Folding a level SHALL move the count and never lose or repeat it, so the sum over the drawn chats is the number of open questions, and no second number beside it repeats them. The tab of a chat, the tab of a project out of sight, a pinned tile and a row of the Agents page SHALL say it too: a pinned tile with the row's own sign, at every width, the others with a chip. The board's card whose agent asks SHALL draw the question itself (KANBAN-ASK-WORKING-01), not its number. Pressing the chip, or the sign of a row that speaks for others, SHALL bring the chat in front with its deck in sight, for a sum the chat whose agent is stopped first. The tooltip of a sum SHALL say which chats ask. In every state of the row its words and numbers SHALL read at 4.5:1 and its glyphs at 3:1, on the veil of a row that asks too. An answer SHALL take the question off the row in every window without a reload.

#### Scenario: Two questions, then their answers

- **GIVEN** a chat with a sub-agent and a card, in two windows
- **WHEN** its agent pins two questions
- **THEN** its row ends with the amber sign and «2», and its second line says what is asked: the row grows by that line alone, its top and its name stay where they were
- **AND** answering them one by one brings it to the sign alone and then takes it away, in both windows

#### Scenario: A closed project

- **GIVEN** a project with a chat whose agent is stopped on a question and has one pinned, and another chat with one pinned
- **WHEN** the person closes the project in the sidebar
- **THEN** its row ends with the amber sign and «3», less what a chat kept in sight under it says itself, and pressing the sign opens the chat whose agent is stopped

#### Scenario: The name keeps its room

- **GIVEN** the column at its usual width and a chat with a sub-agent, a card and twelve questions
- **THEN** the sign shows «12» whole, one capsule says the sub-agents and the cards, and at least sixteen letters of the name are read, none of them cut by the edge of the row

#### Scenario: A chat nested under another, or in a merged project

- **GIVEN** a chat with a question nested under another one, and one in a project merged into a parent
- **THEN** with the mother's children folded the mother's row shows it, unrolled the chat's own row does
- **AND** with the parent project folded the parent's row shows the question of the merged project

#### Scenario: A chat drawn out of its project is counted once

- **GIVEN** the view by state, a chat whose agent is stopped in its own section, and two chats with a question each left in their project
- **WHEN** the person closes the section that holds the project
- **THEN** it shows «2», and the stopped chat's own row has its sign

#### Scenario: Pressed while the project is not there yet

- **GIVEN** a card on the Board whose agent asks, and its project left on another chat and not opened since the reload
- **WHEN** the person presses the chip on the card
- **THEN** the project opens on the chat that asks

#### Scenario: A chat in one of the person's folders

- **GIVEN** an open folder of the sidebar holding a project, and a chat of that project with a question
- **THEN** the chat's own row ends with the amber sign and its second line says what is asked, as it does outside a folder
- **AND** with the folder shut, the folder's row says that a chat waits
