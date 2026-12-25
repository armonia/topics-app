### Requirement: OPENQ-11 - A chat's questions are counted on its row, like its agents and cards

The system SHALL draw on the row of a chat with questions for the person one chip with their number, in the shape, size and line of the chips that count its sub-agents and its cards, and before them. The number SHALL be the one of the deck above the composer: the pinned questions plus the one that stops the agent, read from the list the bell shows. A chip with a question that stops an agent SHALL carry another glyph, and not only another ink. With no question there SHALL be no chip. A chip that appears, changes or goes SHALL NOT change the height of the row nor move the start of its name.

Every open question SHALL be counted exactly once in the column, on the drawn row nearest to its chat: the chat's own row when it is drawn, else the first drawn row above it (the chat it is nested under, its project, the project it is merged into, its group, its section, its tile). A pinned chat whose row is drawn too, as a tile and among its project's rows, SHALL say it on both. Folding a level SHALL move the count and never lose or repeat it, so the sum over the drawn chats is the number of open questions, and the notification numbers beside the chips leave them out. The tab of a chat, the tab of a project out of sight, a pinned tile, a row of the Agents page and the board's card whose agent asks SHALL draw the same chip. On a pinned tile too narrow for the chip, a sign on its icon with the chip's glyph, ink and accessible label SHALL stand in for it. Pressing the chip SHALL bring the chat in front with its deck in sight, for a sum the chat whose agent is stopped first. The chip SHALL have a tooltip only for what it does not show: that the agent is stopped, and which chats of a sum ask. On the fill of a row that asks, has finished or has failed, every chip of the row SHALL read at the peak of the fill's pulse too: 4.5:1 for its number, 3:1 for its glyph. An answer SHALL take the question off the chip in every window without a reload, and the notification number SHALL NOT repeat the question the chip counts.

#### Scenario: Two questions, then their answers

- **GIVEN** a chat with a sub-agent and a card, in two windows
- **WHEN** its agent pins two questions
- **THEN** its row shows «2» before the other two chips, with its height and its name where they were
- **AND** answering them one by one brings the chip to «1» and then takes it away, in both windows

#### Scenario: A closed project

- **GIVEN** a project with a chat whose agent is stopped on a question and has one pinned, and another chat with one pinned
- **WHEN** the person closes the project in the sidebar
- **THEN** its row shows «3» with the glyph of a stopped agent, less what a chat kept in sight under it says itself, and pressing it opens the chat whose agent is stopped

#### Scenario: The name keeps its room

- **GIVEN** the column at its usual width and a chat with a sub-agent, a card and twelve questions
- **THEN** the questions' chip shows «12» whole, the sub-agents and the cards share one chip whose label says both numbers, and at least twelve letters of the name are read, none of them cut by the edge of the row, also when the row is lit and shows its number of news, whose time then gives its place to the name
- **AND** on a closed project of the same width the questions take the place of the board's numbers

#### Scenario: A chat nested under another, or in a merged project

- **GIVEN** a chat with a question nested under another one, and one in a project merged into a parent
- **THEN** with the mother's children folded the mother's row shows it, unrolled the chat's own row does
- **AND** with the parent project folded the parent's row shows the question of the merged project

#### Scenario: A chat drawn out of its project is counted once

- **GIVEN** the view by state, a chat whose agent is stopped in its own section, and two chats with a question each left in their project
- **WHEN** the person closes the section that holds the project
- **THEN** it shows «2», and the stopped chat's own row shows «1»

#### Scenario: Pressed while the project is not there yet

- **GIVEN** a card on the Board whose agent asks, and its project left on another chat and not opened since the reload
- **WHEN** the person presses the chip on the card
- **THEN** the project opens on the chat that asks
