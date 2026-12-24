### Requirement: KANBAN-WORK-METER-02 — In the column every work with an estimate carries its line

A row of the column that stands for a piece of work (the chat of a card at work or failed, a card under the chat that opened it, a sub-agent) SHALL show the line of KANBAN-WORK-METER-01 whenever that work has an estimate, on time or late, and the time worked on the line of its name. Without an estimate it SHALL show the time worked and no line. A row that waits (a question, a permission, the machine's load, work of its own) SHALL say what for in words in place of the line, so the reason is read without a pointer; a sub-agent that waits SHALL NOT read as at work.

The line SHALL take the place of the second line of words: the row SHALL keep its height, and its name SHALL NOT move when the line comes, advances or goes. On an attention fill the line SHALL take the ink of the row.

With twenty works at once the column SHALL stay light: a stopped line SHALL ask for no drawing, and a running one SHALL change only when its position or its figure does, never with an animation.

#### Scenario: twenty works
- **GIVEN** twenty chats of cards at work, one without an estimate and two waiting
- **WHEN** the column is open at 375, 768, 1440 or 3440 pixels, light or dark
- **THEN** seventeen rows SHALL have a line, one only its time and two what they wait for, every row as high as before

#### Scenario: a failed one
- **GIVEN** a card that failed after its agent worked in a chat
- **WHEN** that chat is in the column
- **THEN** its line SHALL stay where the work stopped, with a red dot

#### Scenario: a late one among the others
- **GIVEN** a work past its revised estimate
- **WHEN** its row is in the column
- **THEN** the stretch past the first estimate SHALL be amber, and the rows on time SHALL have no amber

> Tests: `tests/e2e/sidebar-work-line.spec.ts`, `client/src/components/Board/WorkMeter.test.tsx`.
