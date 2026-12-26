### Requirement: CHAT-DELETE-01 — A person deletes a chat forever, with its memory and files

The chat menu (sidebar row, long press on the phone, archived rows, tab sheet)
SHALL offer «Elimina per sempre» beside «Archivia», which stays as it is. One
confirmation SHALL name the chat, say what goes and that it cannot be undone,
say how many child chats stay detached and that backups already made go when
they expire. Cancel and Esc SHALL change nothing.

Confirmed, the system SHALL stop a running turn and then remove the messages,
reasoning and tool calls, the attachments, voice notes and screenshots, the chat
memory, the engine session transcripts and the search entries. A file another
chat or a card also uses SHALL stay. A general memory card SHALL be listed only
when its recorded origin is a session of this chat, unticked, and removed only
when ticked; cards with no recorded origin SHALL be counted, never guessed.

A piece that cannot be removed SHALL be named, and the chat SHALL stay listed:
it is never reported deleted half done. The gesture is a person's only: agent
credentials, session tokens, the server's own requests and scheduled jobs SHALL
be refused, and no agent tool offers it.

#### Scenario: cancel leaves everything

- **GIVEN** a chat with messages, an attachment and a memory
- **WHEN** the person opens «Elimina per sempre» and presses Cancel or Esc
- **THEN** the chat, its files and its memory are as they were

#### Scenario: nothing is left after a restart

- **GIVEN** a chat with messages, an attachment, a memory and a transcript, and a second chat that shares a file
- **WHEN** the person confirms and the server restarts
- **THEN** API, search, disk and transcript hold nothing of the first chat
- **AND** the second chat and the shared file are untouched

#### Scenario: a part that will not go

- **GIVEN** a chat one of whose parts cannot be removed
- **WHEN** the person confirms
- **THEN** the dialog names that part and the chat is still there
