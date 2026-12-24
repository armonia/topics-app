## Purpose

Whatever a person writes survives a reload and a restart (card 4fb2a2b4).

## Requirements

### Requirement: TDRAFT-01 - A field where a person writes a sentence keeps its text

The system SHALL save on every change the text of each field where a person writes a sentence (a prompt, a note, a comment, a title, a description, a message), under a stable key, and SHALL remove it once the write is confirmed or the person cancels. A failed write SHALL leave the text. Passwords, codes, tokens, keys and anything typed into a terminal SHALL never be saved.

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

### Requirement: TDRAFT-03 - Unsaved edits of a file come back

The system SHALL keep the unsaved text of a file edited in the app (the Files tab of a project and the file pane) across reloads, restarts and the pane being dropped, and the Files tab SHALL reopen the files that have unsaved text. It SHALL drop that text once the file is saved or the person confirms closing without saving. A file that holds secrets by its name (environment files, keys, credentials) SHALL never be copied to storage.

#### Scenario: Back from other projects

- **GIVEN** an unsaved edit in a file of a project and an unsent commit message
- **WHEN** the person works on five other projects, reloads and comes back
- **THEN** the file is open with the edit, and the commit message is there

#### Scenario: A file of secrets

- **GIVEN** an unsaved edit in an environment file
- **WHEN** the edit is made
- **THEN** nothing of it is written to storage
