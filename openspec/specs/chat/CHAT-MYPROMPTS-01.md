### Requirement: CHAT-MYPROMPTS-01 - The person's own messages stay one gesture away

While a chat is read, the message of the person that the text on screen answers
SHALL stay on one line at the top of the transcript once nothing of it is left to
read, with its number: what is behind the bar counts as gone, since the ground of
the bar is full. At no point of a scroll SHALL an answer be under the bar with
neither its message nor the line. The line SHALL offer that message, the one before, the
one after, its whole text and the list of all of them, to filter. It SHALL lie
over the transcript, move nothing when it appears, and be absent while its
message is on screen by scrolling, or in a pane under 480 px of height. While it
shows, what passes above it SHALL be behind the veil of the title row
(CHROME-UNDER-02), never sharp text. After a jump the message rests right below
the line, which keeps its arrows and says only its number: no message SHALL be
readable twice. Under a
finger its buttons SHALL be 44 px and the list a sheet.

The list SHALL hold every message the person typed on the active branch, loaded
or not, with the numbers shown beside the bubbles. Rows written by the machine or
by another agent SHALL NOT count, marked or recognised by how they open. The part
above the loaded page comes from `POST /api/history-prompts` and is kept on the
device, so it is there before the server answers. A guest SHALL walk through the
loaded ones only.

A jump SHALL put the message at the top, clear of the line, also when the rows
above it had to be fetched. It is the reader's hand on the view: a running answer
SHALL NOT take it back to the bottom until the reader returns there. On the way
no frame SHALL show an empty chat, however far the message is.

#### Scenario: reading back

- **GIVEN** a chat of 60 messages opened at its end
- **WHEN** the reader scrolls up
- **THEN** the line shows the message being answered, changes with it, and no layout shift is counted

#### Scenario: a far jump

- **GIVEN** a chat of 640 messages of which only the last page is loaded
- **WHEN** the first one is picked
- **THEN** every frame until it rests shows text, that of the old place or of the new one

#### Scenario: a jump during an answer

- **GIVEN** an answer still arriving
- **WHEN** message 12 is picked from the list
- **THEN** it rests at the top and stays there while the answer grows and after it ends
