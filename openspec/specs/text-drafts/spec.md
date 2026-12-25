## Purpose

Whatever a person writes survives a reload and a restart (card 4fb2a2b4).

## Requirements

### Requirement: TDRAFT-01 - A field where a person writes a sentence keeps its text

The system SHALL save on every change the text of each field where a person writes a sentence (a prompt, a note, a comment, a title, a description, a message), under a stable key, keep it for up to 30 days of no writing, and SHALL remove it once the write is confirmed or the person cancels. A failed write SHALL leave the text. Passwords, codes, tokens, keys and anything typed into a terminal SHALL never be saved.

#### Scenario: A reload in the middle of a sentence

- **GIVEN** a sentence half written in one of these fields
- **WHEN** the page is reloaded and the same field is opened again
- **THEN** the text is there

#### Scenario: The write is refused

- **GIVEN** a sentence being saved
- **WHEN** the server refuses it
- **THEN** the text is still there

### Requirement: TDRAFT-02 - A new free-text field without a draft fails the checks

The system SHALL fail `check:text-drafts` on a field mounted by the app that keeps no draft and is not listed, with its reason, in `scripts/text-draft-exceptions.json`, and on an exception that no longer matches a field. A listed reason SHALL cover one field: more fields with the same value in a file fail unless the entry states their count.

#### Scenario: A bare field

- **GIVEN** a component with a text field held only in component state
- **WHEN** the check runs
- **THEN** it exits 1 and names the file, the line and the field

### Requirement: TDRAFT-03 - The reply to a card lives on the server only

The system SHALL keep the half written reply to a card on the server and in no browser storage, so that the card, its drawer and another device show the same text, and a reply already sent from one device SHALL NOT come back on another. What is being typed SHALL NOT be overwritten by a re-read. A write the server did not confirm SHALL be kept on screen and sent again. Nothing SHALL be written before the replies were read successfully, so the replies of other cards are never replaced by an empty set.

#### Scenario: Sent from the phone

- **GIVEN** a reply half written on the computer
- **WHEN** it is sent from another device and the computer comes back in front
- **THEN** the field is empty

#### Scenario: The server restarts while the person types

- **GIVEN** a reply whose write the server refused
- **WHEN** the replies are read again
- **THEN** the typed text is still there, and it is written when the server answers

### Requirement: TDRAFT-04 - A draft never goes over a value that changed

The system SHALL keep, with the draft of a saved text, the value it started from. When the saved value is no longer that one, the system SHALL show it next to the field, ask which of the two stays, and SHALL NOT write the draft until the person chooses; leaving the field SHALL NOT save it.

#### Scenario: An agent rewrote the description

- **GIVEN** a description half rewritten and a reload
- **WHEN** an agent has written a new one and the person opens the field and leaves it
- **THEN** a warning shows the new text, nothing is saved, and the draft is kept

Unsaved edits of a file are not a draft of this capability: see WINDOW-08.
