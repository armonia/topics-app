### Requirement: OPENQ-11 - A chat's questions are counted on its row, once

The row of a chat with questions for the person SHALL say how many. When the chat waits, its amber sign (LAYOUT-47) SHALL carry the number, one being the sign alone, and its second line SHALL say what is asked. While its agent goes on working, the questions SHALL be the first segment of the row's capsule, the only one with a colour. Never both. The number SHALL be the one of the deck above the composer: the pinned questions plus the one that stops the agent, read from the list the bell shows. With no question there SHALL be neither. A question that comes or goes SHALL NOT change the height of a row that has its two lines, nor move the start of its name.

The number of a parent (a folder, a project, a chat with others under it, the tile of one) says rows, not questions, and the same open and shut (LAYOUT-47): a chat that asks is one of them, whatever it asks, and no chip beside that number repeats it. The questions themselves are the chat's to say, on its own row; one with no row SHALL count on the first row above it (the chat it is nested under, its project, the project it is merged into). A group and a section SHALL say the questions of what they hold only while they are folded, each once. A pinned chat whose row is drawn too, as a tile and among its project's rows, SHALL say it on both. The tab of a chat, the tab of a project out of sight, a pinned tile and a row of the Agents page SHALL say it too: a pinned tile with the row's own sign, at every width, the others with a chip. The board's card whose agent asks SHALL draw the question itself (KANBAN-ASK-WORKING-01), not its number. Pressing the chip, or the sign of a row that speaks for others, SHALL bring the chat in front with its deck in sight, for a sum the chat whose agent is stopped first. The tooltip of a sum SHALL say what it is made of and the first names. In every state of the row its words and numbers SHALL read at 4.5:1 and its glyphs at 3:1, on the veil of a row that asks too. An answer SHALL take the question off the row in every window without a reload.

#### Scenario: Two questions, then their answers

- **GIVEN** a chat with a sub-agent and a card, in two windows
- **WHEN** its agent pins two questions
- **THEN** its row ends with the amber sign and «2», and its second line says what is asked: the row grows by that line alone, its top and its name stay where they were
- **AND** answering them one by one brings it to the sign alone and then takes it away, in both windows

#### Scenario: A closed project

- **GIVEN** a project with a chat whose agent is stopped on a question and has one pinned, and another chat with one pinned
- **WHEN** the person closes the project in the sidebar
- **THEN** its row has the amber sign and «2», the chats that ask, as it had open, and pressing the sign opens the chat whose agent is stopped

#### Scenario: The name keeps its room

- **GIVEN** the column at its usual width and a chat with a sub-agent, a card and twelve questions
- **THEN** the sign shows «12» whole, one capsule says the sub-agents and the cards, and at least sixteen letters of the name are read, none of them cut by the edge of the row

#### Scenario: A chat nested under another, or in a merged project

- **GIVEN** a chat with a question nested under another one, and one in a project merged into a parent
- **THEN** the mother's row counts it with her children folded and unrolled, and unrolled the chat's own row says it too
- **AND** the parent project's row counts the chat of the merged project, folded and open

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
- **AND** the folder's row counts it, shut and open
