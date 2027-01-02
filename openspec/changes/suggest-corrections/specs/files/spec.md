## ADDED Requirements

### Requirement: FILE-32 — A text is corrected where it is read

A `.md`, `.markdown` or `.txt` file in the panel, and a text block of a finished reply in the chat, SHALL offer one command, «Correggi», that turns the text into an editable one in place. What is removed SHALL stay struck and what is added SHALL be marked; a selected phrase SHALL take a note; pressing a change SHALL offer to undo that one only. A paste SHALL come in as plain text.

The corrections SHALL save by themselves, on the device and on the server; a save the server refuses SHALL be said and retried. The text they started from SHALL NOT be written over. A note still being written SHALL NOT be dropped by a delivery, by another note or by the removal of one, and a delivery the chat refuses after the text was written in again SHALL leave what is there.

One button SHALL hand them to the chat as an ordinary message naming, for each correction, its line, the words before and after, and each note with its phrase, and asking the agent to say for each one whether it went in, and why.

#### Scenario: Correct and deliver
- **GIVEN** a text block of a reply
- **WHEN** the person replaces a word, removes a line, pastes a new one, adds a note, undoes one change and delivers
- **THEN** the chat SHALL receive the remaining corrections and the note, character for character

#### Scenario: Another device
- **GIVEN** corrections saved and not delivered
- **WHEN** the same text is opened from a device that holds nothing of them
- **THEN** they SHALL be there
