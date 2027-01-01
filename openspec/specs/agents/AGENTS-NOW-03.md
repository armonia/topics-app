### Requirement: AGENTS-NOW-03 — Questions first, and one number for Agents

What needs the person SHALL start with the open questions of the chats, one row each with the question, who asks and «Answer», which opens the chat, read from the bell's own list. The cards are the Board's: they SHALL be one row at the foot with the number of the Board tile, which opens the Board, and SHALL be in no number of Agents, so the same card is never in two totals. An automation to switch on whose date falls within a day SHALL be a row of its own, nearest first, with the day and the hour; one whose date has passed SHALL say so and come last. When it would run SHALL be said in words, never as a cron expression. The number of the Agents tile and the one beside «Now» SHALL be the same: the questions of the chats, the automations that wait and what is broken, never what works; the automations to switch on SHALL count one by one when due within a day, and all the others as one. The numbers of the self-check SHALL read in Italian, with the right singular, and in days from two days on.

#### Scenario: a question among many automations
- **GIVEN** a chat with an open question and twenty automations to switch on
- **WHEN** «Now» opens
- **THEN** the question is the first row, and «Answer» opens the chat on it

#### Scenario: a date that falls today
- **GIVEN** a job for today at 10, never switched on
- **WHEN** «Now» opens
- **THEN** it has its own row that says «today at 10:00», outside the one that groups the rest

#### Scenario: the same number
- **WHEN** «Now» is open, another place of the page is, or the page is closed
- **THEN** the tile and «Now» say the same number

#### Scenario: cards that wait too
- **GIVEN** a chat with a question, sixty-seven cards that wait and twenty-two automations to switch on, none due today
- **WHEN** «Now» opens
- **THEN** what needs the person counts two, and its last row says that sixty-seven cards wait and opens the Board
