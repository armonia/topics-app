### Requirement: CHAT-TABLET-01 — On a tablet the conversation keeps the height

Under a finger, in a chat at least 512 wide, the goal, the sub-agents and the changed files SHALL stand behind one row over the field and open by hand (CHAT-WORK-01), and what opens SHALL use the chat's width instead of its height: the sub-agents SHALL be two on a line, each with its name and its time, one left over and every command having a line to itself, and the commands of the changed files SHALL stand on the line that counts them. Every row SHALL stay at least 44 tall. With a goal, four sub-agents and changed files, the conversation SHALL keep more than 60% of the height between the top of the chat and the field, on a tablet lying down and upright. On the goal's row nothing SHALL be drawn over anything else at any width of the chat: who proposed it is a sign in its text, and its commands open from one button, one finger-tall row each. The times SHALL line up and stop before the strip's edge. With a mouse, and on a phone, the strips SHALL be as they were.

#### Scenario: lying down
- **GIVEN** a tablet of 1194x834 with the file panel open, a goal with its plan, four sub-agents and fourteen changed files
- **WHEN** the chat is at its end
- **THEN** more than 60% of the height above the field is the conversation

#### Scenario: the goal beside an open panel
- **GIVEN** the same chat
- **WHEN** its work is opened
- **THEN** the goal's text, the count and the button of its commands share no pixel, and a tap on the button opens them
