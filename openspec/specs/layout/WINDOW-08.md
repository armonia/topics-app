### Requirement: WINDOW-08: Text typed in a file is never lost without a yes

Text typed in a file and not saved SHALL be kept from the moment it is typed, in one
place for every editor that can write a file: the file tab, the files open inside the
"File" tab, a memory card. Closing or moving a tab, a project or a window, reloading,
quitting, a crash and a window made too narrow for the same layout SHALL NOT need to
warn anyone, and SHALL lose nothing.

The text SHALL end only when it is saved or when the person throws it away. A file
opened again SHALL show it, and say so. While an editor holds it, another window that
opens the same file SHALL show the file and SHALL NOT take that text, however slow the
window that holds it is to answer.

An editor that shows the text of a file SHALL take every letter, also while the file is
still being read and what it shows is the copy kept on the device. A reading of the file
SHALL NOT replace a text the person began to change: if the file holds another one, the
person SHALL be told as for a file that changed. While a file has text not saved, its copy
SHALL NOT be shown before that text.

A save SHALL say which text it started from. If the file on disk holds another one,
nothing SHALL be overwritten: the person SHALL see that it changed, SHALL be able to
compare the two versions, each under its name and without the editor repeating one of
them, and SHALL choose. While an editor holds text not saved, its pane SHALL NOT be
unmounted to make room. If there is no room to keep the text, the
person SHALL be told at once.

The text of a file that may hold keys, by its name (`.env*`, `*.pem`, `*.key`, `id_*`,
`credentials*`, `.netrc`, `.npmrc` and the like, not their public examples), by its
folder or by what the server found in it, SHALL NOT be written on the device, neither
the text not saved nor the copy that makes an opening faster. It SHALL stay in the memory
of its window, so closing and opening its tab loses nothing. The editor SHALL say, while
there is text not saved, that only a save keeps it, and the browser SHALL ask before a reload.

#### Scenario: a file of keys
- **GIVEN** text not saved in the `.env` of a project
- **WHEN** the person looks at the editor, then reloads
- **THEN** the editor SHALL say that the text is not kept, the reload SHALL ask first
- **AND** nothing of the file SHALL be in the storage of the device

#### Scenario: a project dragged out
- **GIVEN** a project with text not saved in one of its files
- **WHEN** the project is dragged into a window, and that window is closed
- **THEN** the text SHALL be in the file's tab at both steps

#### Scenario: several files inside the "File" tab
- **GIVEN** two files with text not saved in the "File" tab of a torn-off window
- **WHEN** the window is closed
- **THEN** both SHALL be open with their text in the main window

#### Scenario: a save right after the last key
- **GIVEN** a file saved the moment after the last key, then written by an agent
- **WHEN** the file opens again
- **THEN** it SHALL show what the agent wrote

#### Scenario: the same file in two windows
- **GIVEN** text not saved in one window
- **WHEN** the same file is opened and closed in another, and the first window closes
- **THEN** the text SHALL still be there

#### Scenario: the file changed while the person was writing
- **GIVEN** a file written by an agent after the person began to type
- **WHEN** the person saves
- **THEN** the file SHALL stay as the agent left it until the person chooses

#### Scenario: letters typed while the file is being read
- **GIVEN** a file opened from the copy kept on the device, its reading not ended yet
- **WHEN** the person types, and the reading ends
- **THEN** every letter SHALL be in the editor
- **AND** if the file holds another text, it SHALL stay as it is until the person chooses

#### Scenario: a window made narrow and wide again
- **GIVEN** text not saved in a file
- **WHEN** the window goes below 768 px and back
- **THEN** the text SHALL be in the file at both widths

The title and the new subtask of a card SHALL be kept in the same way. An editor nobody
touches SHALL NOT read the store: it looks again when another window writes or ends.

#### Scenario: a card half written
- **GIVEN** a card with its title in edit and a subtask half typed
- **WHEN** its window goes and the card is opened in another one
- **THEN** both SHALL be there, and the card SHALL be as it was until the person confirms

A title taken up again, or in edit, while the card got another one SHALL NOT be saved by
leaving the field: the person SHALL see both and choose. A title whose save failed SHALL
be there when the field opens again, and one being saved SHALL NOT open in edit elsewhere.

#### Scenario: the title changed meanwhile
- **GIVEN** a title half written, and another one written on the card since
- **WHEN** the person clicks outside the field
- **THEN** the card SHALL keep its title, and the person SHALL be able to save either
