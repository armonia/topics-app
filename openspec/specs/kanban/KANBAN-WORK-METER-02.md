### Requirement: KANBAN-WORK-METER-02 — In the column every card at work carries its line, every chat its time

A card under the chat that opened it SHALL show the line of KANBAN-WORK-METER-01 whenever its work has an estimate, on time or late, and the time worked at its end. Without an estimate it SHALL show the time worked and no line. A card that waits (a question, a permission, the machine's load, work of its own) SHALL say what for in words in place of the line, so the reason is read without a pointer.

The row of a chat at work (a card's, a sub-agent's) SHALL say the time worked and SHALL NOT have the line: a row with nothing to ask and nothing new is one line of words (LAYOUT-47), and that it works is said by its moving mark. No row SHALL change height, and no name SHALL move, when the line comes, advances or goes.

With twenty works at once the column SHALL stay light: a stopped line SHALL ask for no drawing, and a running one SHALL change only when its position or its figure does, never with an animation.

#### Scenario: twenty works
- **GIVEN** twenty chats of cards at work, one without an estimate, two waiting and one failed, opened by one chat
- **WHEN** the column is open at 375, 768, 1440 or 3440 pixels, light or dark, with the cards of that chat unfolded
- **THEN** sixteen cards SHALL have a line, one only its time and two what they wait for
- **AND** every chat SHALL say its time on one line of words, all of one height

#### Scenario: a late one among the others
- **GIVEN** a work past its revised estimate
- **WHEN** its row is in the column
- **THEN** the stretch past the first estimate SHALL be amber, and the rows on time SHALL have no amber

> Tests: `tests/e2e/sidebar-work-line.spec.ts`, `client/src/components/Board/WorkMeter.test.tsx`.
