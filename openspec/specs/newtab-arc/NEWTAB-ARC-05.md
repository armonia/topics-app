### Requirement: NEWTAB-ARC-05 — The tab changes type where it stands

When a choice opens something new, the tab SHALL keep its place in its row and
its group and SHALL become the chat, terminal, page, editor or project view
asked for, with no second tab and no empty frame of another tab between. The
browser context the empty tab held SHALL be released. A choice that belongs to
another project SHALL open there. When something fails the field SHALL keep its
text and its pictures and SHALL say so. The change SHALL be one step: at no
frame does the bar show the empty tab beside what it became, nor does the
column show both rows, even when the server announces the new chat or terminal
before it answers the request. A second Enter while the first is still
leaving SHALL do nothing.

What is written in the tab SHALL be readable by every window of the app, SHALL
go when the tab becomes something else, and SHALL come back with a tab reopened:
the texts of the last ten closed tabs are kept for thirty days, then deleted.
The text that Escape takes away is of that window alone and is not stored.

While the first message is on its way it SHALL NOT also be in the chat's field,
and what is written there meanwhile SHALL be kept: after the message when it
comes back, alone when the chat is born.

The row that starts a chat SHALL name the model the chat will have. A model and
an effort chosen on that row SHALL be on the chat when it is made, before its
first turn, SHALL leave the text in the field with the caret back on it, and
SHALL be of that chat alone: the choice new chats inherit does not change.

A pasted picture SHALL be shown attached to the field and SHALL go with the
first message.

#### Scenario: a question becomes a chat in the same place
- **GIVEN** a project window with the new tab between two tabs
- **WHEN** a question is typed and Enter pressed
- **THEN** the tab between the two SHALL be the chat, with the question sent, and the number of tabs SHALL NOT change

#### Scenario: the model chosen beside the field
- **GIVEN** a text written in ⌘K, in the tab ⌘N opens, or in a new tab of a project
- **WHEN** another model is chosen on the row that starts the chat, and Enter pressed
- **THEN** the request that makes the chat SHALL carry that model, and the first message SHALL be that text

#### Scenario: the announcement beats the answer
- **GIVEN** a server that announces the new chat or terminal before answering who asked for it
- **WHEN** the empty tab becomes it
- **THEN** the number of tabs in the bar and of rows in the column SHALL be the same at every frame

#### Scenario: a picture goes with the message
- **GIVEN** a picture pasted in the new-tab field
- **WHEN** Enter is pressed
- **THEN** the chat's first message SHALL carry it

#### Scenario: the chat is not born
- **GIVEN** a server that refuses the new chat, or a network that is down, and no chat drawn yet in the window
- **WHEN** a text is sent from the new tab
- **THEN** the text SHALL be in the chat's field, a notice SHALL say that the chat did not open, and the text SHALL still be there after a reload

#### Scenario: the same inside a project
- **WHEN** the chat is refused in a project window
- **THEN** the new tab SHALL stay with its text and its pictures, with the same notice

#### Scenario: the list read again while the chat is being made
- **GIVEN** a message sent from a new tab, and the request that makes its chat not answered yet
- **WHEN** the app reads the whole list again and the new chat is in it
- **THEN** no frame draws the chat beside the tab it is about to replace
