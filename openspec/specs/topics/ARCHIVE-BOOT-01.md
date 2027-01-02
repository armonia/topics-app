### Requirement: ARCHIVE-BOOT-01 - A window holds the live chats and a sample of the archive, and nothing of the archive is lost

The list the window loads at start SHALL carry the live chats only. An archived chat SHALL NOT be in it, nor in the sidebar while archived rows are off, nor in the copy of the live chats the device keeps, once that copy has been written over with the new list. The archive SHALL NOT be kept on the device. Showing archived rows SHALL bring the chat's row back, and opening it SHALL restore the chat.

Of the archive the window SHALL hold a sample: of each folder its latest chat and the latest four no agent started. The whole archive SHALL be loaded only when a surface draws or searches it (archived rows, ⌘K, a text in a new tab, a mention), and SHALL be let go two minutes after the last of them closes. A surface waiting for it SHALL NOT say there are no results, and past 300 ms SHALL say it is still looking.

An archived chat named on screen (an open tab, a pin, a lit chat, the chat of a card) SHALL be asked to the server by id. An open tab SHALL close when the server answers that its chat is archived, and SHALL NOT close because the answer is late or fails. News of an archived chat the window does not hold SHALL be ignored. The global coordinator SHALL NOT be unarchived by being opened.

A closed chat the person opens, by any road, SHALL keep its tab until the server has reopened it. When the reopening fails the tab SHALL stay, say what happened and offer to try again. It SHALL say it in one row above the field where the person writes, with the messages and the draft left in view and in use, and with the reason the server gave, if it gave one. A reopening with no answer after 20 seconds SHALL count as failed. The row SHALL go away when the chat is reopened from elsewhere. A chat the window holds as open SHALL NOT be asked to be reopened, and a refusal SHALL leave it as it was. A tab the person has closed, in a project too, SHALL NOT be held open by an earlier attempt, nor opened again by the answer to it, however late; where closing archives, a chat closed while its reopening travels SHALL end archived. A chat of a project SHALL open its project, even one whose tab was closed. While the reopening travels, and after a failure until the next attempt is due, the chat SHALL NOT be asked to the server again. A chat the window does not know SHALL NOT be counted among those that need the person.

#### Scenario: The window starts after a chat was archived elsewhere
- **GIVEN** a chat this device keeps a copy of, archived from another device
- **WHEN** the window reloads
- **THEN** the boot list and the sidebar SHALL NOT hold it, and the device's copy SHALL drop it when the boot list is written over it

#### Scenario: The chat comes back from the archive
- **GIVEN** an archived chat, with archived rows shown
- **WHEN** the person opens its row
- **THEN** its tab SHALL open and the chat SHALL no longer be archived

#### Scenario: A search finds a closed chat
- **GIVEN** a window that has not searched yet
- **WHEN** the person writes the name of an archived chat in ⌘K and the archive takes a second to come
- **THEN** the list SHALL say it is searching the closed chats and never that nothing was found, and then SHALL show the chat

#### Scenario: The answer about an open tab does not come
- **GIVEN** an open tab whose chat is not in the live list
- **WHEN** the server does not answer for it
- **THEN** the tab SHALL stay, and SHALL close once the server says the chat is archived

#### Scenario: A card whose agent's chat is archived
- **GIVEN** a card assigned to an archived chat the window does not hold
- **WHEN** the card is drawn
- **THEN** it SHALL offer to open the session, and SHALL say the session is over only if the server has no such chat

#### Scenario: The server is restarting when a closed chat is opened
- **GIVEN** a closed chat the window does not hold
- **WHEN** the person opens it from a link or with ⇧⌘T and the server refuses
- **THEN** its tab SHALL stay and SHALL say it could not be reopened, and «Retry» SHALL reopen it in the same tab

#### Scenario: The server refuses to reopen a chat, and says why
- **GIVEN** a closed chat whose working copy cannot be restored
- **WHEN** the person opens it
- **THEN** one row above the field SHALL give the reason of the server, and the messages and the draft SHALL stay in view

#### Scenario: The server restarts while an open chat comes back with ⇧⌘T
- **GIVEN** a chat whose tab was closed and that is not archived
- **WHEN** the person presses ⇧⌘T and the server does not answer
- **THEN** the tab SHALL come back with its messages, and the chat SHALL NOT become archived

#### Scenario: A closed chat of a project whose tab was closed
- **GIVEN** a project whose tab the person closed
- **WHEN** they open one of its closed chats from a link, a card or a notification
- **THEN** the project SHALL open on that chat
