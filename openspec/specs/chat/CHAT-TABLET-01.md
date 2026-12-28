### Requirement: CHAT-TABLET-01 — On a tablet the conversation keeps the height

Under a finger, on a tablet lying down and upright, the conversation SHALL keep more than 60% of the height between the top of the chat and the field, with a goal, four sub-agents and the changed files going: they stand in the chat's work (panel or sheet, CHAT-WORK-01), never over the field. There, in a surface at least 512 wide, the sub-agents SHALL be two on a line, each with its name and its time, one left over and every command having a line to itself, and the commands of the changed files SHALL stand on the line that counts them. Every row SHALL stay at least 44 tall. On the goal's head nothing SHALL be drawn over anything else: who proposed it is a sign beside the words, and its commands open from its menu, one finger-tall row each. The times SHALL line up and stop before the list's edge. With a mouse, and on a phone, the rows SHALL be as they were.

#### Scenario: lying down
- **GIVEN** a tablet of 1194x834 with the file panel open, a goal with its plan, four sub-agents and fourteen changed files
- **WHEN** the chat is at its end
- **THEN** more than 60% of the height above the field is the conversation

#### Scenario: the goal beside an open panel
- **GIVEN** the same chat
- **WHEN** the goal's row is drawn
- **THEN** its text, who proposed it and the count share no pixel, and a tap on its menu opens its commands
