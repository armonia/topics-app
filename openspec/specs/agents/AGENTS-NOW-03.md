### Requirement: AGENTS-NOW-03 — Questions first, and one number for Agents

What needs the person SHALL start with the open questions of the chats and of the cards, one row each with the question, who asks and «Answer», which opens the chat or the card. They SHALL be read from the bell's own list, so the two never disagree. An automation to switch on whose date falls within a day SHALL be a row of its own, nearest first, with the day and the hour; one whose date has passed SHALL say so and come last. When it would run SHALL be said in words, never as a cron expression. The number of the Agents tile and the one beside «Now» SHALL be the same: what waits for the person plus what is broken, never what works.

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
