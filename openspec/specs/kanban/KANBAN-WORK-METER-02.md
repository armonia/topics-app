### Requirement: KANBAN-WORK-METER-02 — In the column a row at work carries its time, and its line where it has an estimate

A row that works and has an estimate (a chat, a sub-agent, a terminal, a card under the chat that opened it) SHALL have a line on its lowest pixels, from the first letter of its name to the vertical where pills and times end, 1 px thick: the line of KANBAN-WORK-METER-01, on time or late. Without an estimate there SHALL be no line: dotted from end to end, with no dot and no mark, it measured nothing and read as a stray underline of the tab. The time worked SHALL stand at the end of the row where it has no pills.

Work that waits (a question, a permission, the machine's load, work of its own) SHALL have no line; a card says what for in words, so the reason is read without a pointer. A quiet row, a folder and a project SHALL have no line, and neither SHALL a coloured row (needs you, to read, failed): there it would read as a second border. The line is not a second line of words (LAYOUT-47): no row SHALL change height, and no name, sign, pill or time SHALL move or be cut, when the line comes, advances or goes.

With twenty works at once the column SHALL stay light: a stopped line SHALL ask for no drawing, and a running one SHALL change only when its position or its figure does, never with an animation.

#### Scenario: twenty works
- **GIVEN** twenty chats of cards at work, one without an estimate, two waiting and one failed, opened by one chat
- **WHEN** the column is open at 375, 768, 1440 or 3440 pixels, light or dark, with the cards of that chat unfolded
- **THEN** sixteen cards SHALL have the line of their estimate, one no line and two what they wait for
- **AND** their chats SHALL have the same lines, on one line of words, all of one height

#### Scenario: a late one among the others
- **GIVEN** a work past its revised estimate
- **WHEN** its row is in the column
- **THEN** the stretch past the first estimate SHALL be amber, and the rows on time SHALL have no amber

> Tests: `tests/e2e/sidebar-work-line.spec.ts`, `tests/e2e/sidebar-state-by-name.spec.ts`, `client/src/components/Board/WorkMeter.test.tsx`.
