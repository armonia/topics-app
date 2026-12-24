### Requirement: CHAT-MYPROMPTS-03 - A rail of ticks on the right, one per message of the person

Where the column of text leaves room beside it, a rail SHALL show one tick per
message of the person, 6 px from the edge so the scroll bar stays free, and never
over the text. Over 60 messages, or fewer in a low pane, a tick SHALL stand for an
even group of them. It SHALL be absent with fewer than three messages, without
room, and on a phone. At rest a tick SHALL have a contrast of at least 3:1 with
the ground of the chat, in the light and in the dark theme.

Under the pointer a tick and its neighbours SHALL grow and a preview SHALL show
number, time and two lines. A click SHALL go to the message, or open the list on
a group; dragging SHALL show each message passed and go to it only on release.
From the keyboard the rail SHALL be one stop: arrows move, Enter goes, Esc leaves.

Following the scroll SHALL cost under 1 ms a frame with 10, 640 and 5,000
messages.

#### Scenario: from the rail to an old message

- **GIVEN** a chat of 40 messages opened at its end
- **WHEN** the pointer rests on the tenth tick and clicks
- **THEN** the preview says #10 and the transcript lands on it

#### Scenario: a group

- **GIVEN** a chat of 640 messages
- **WHEN** a tick is clicked
- **THEN** the list opens on the first message of that group
