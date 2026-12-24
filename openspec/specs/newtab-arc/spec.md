# newtab-arc Specification

## Purpose

The new tab is one field for everything Topics opens: a chat, a web page, a
file, a command, a page of Topics, something closed. Typing proposes what the
text can become, the first row is what Enter does, and the tab then changes
type where it stands. What decides is a fixed set of rules on this device, never
a model and never the network. The tab's sheet and the address bar are
untouched: they are for a page already open.

New file rather than a section of `remote-browser`, decided in change
`newtab-arc`: these requirements are the page's whole contract, and they read
better together than scattered across the browser's navigation,
agent-interaction and rendering requirements.

## Requirements

### Requirement: NEWTAB-ARC-01 — The field is there at once and keeps the keys

When a new tab appears, its field SHALL be in the first painted frame and SHALL
hold the keyboard focus in that frame: no character typed right after opening
the tab is lost. The tab's sheet SHALL NOT open by itself. Coming back to the
tab, or a native view letting go of the keyboard, SHALL give the caret back to
the field, never taking it from another field in use. The field SHALL grow with
its text up to half of the pane, then scroll.

Until it goes somewhere an empty tab is not a page: in the bar and in the column
its icon SHALL be the same «+», and it SHALL carry no page command (reload, page
menu, address).

The empty page SHALL offer what to resume, what to create and the project's
usual scripts. The boxes SHALL leave no hole at any width. «Project» SHALL be one of
them: the field then looks among the projects, and a name that is not there
creates one; in the desktop app the system's folder panel is offered too. The
word for a project SHALL do the same. Among what to resume SHALL be one row with the number of the
project's cards that wait for the person, which opens the Board, and the file
of the project changed last; each only when there is one. The terminal agents
SHALL be one box with their menu: only the agents installed on this machine,
the last one used first. The name of an installed agent typed in the field
SHALL start it. A script SHALL run with the project's own package manager: its
lockfile, or the one its manifest declares. Last, on one line, SHALL be the
sites visited most, their names whole, each with a command that forgets it; the same command SHALL
be on the rows of pages seen that a text proposes.

What the server answers after the page appeared SHALL NOT move anything already
drawn: a row still to come has its place kept, or waits for the next time the
page is shown.

The page SHALL be laid out on the width of its pane, not of the window. It
SHALL travel in its own chunk, fetched while the app is idle.

Escape SHALL NOT lose a text: undo SHALL bring back the one it took away, in the
same tab or in the next one. The key that confirms a composition of an input
method SHALL start nothing, and the system SHALL NOT correct the field.

#### Scenario: a fresh tab has the caret and no sheet
- **GIVEN** a browser pane with no url
- **WHEN** its new-tab page appears
- **THEN** `document.activeElement` SHALL be the new-tab field, and no tab sheet SHALL be open

#### Scenario: an empty tab is a «+»
- **GIVEN** a tab just opened that went nowhere
- **WHEN** the pointer is on it
- **THEN** its icon SHALL be a «+» in the bar and in the column, with no reload and no page menu

#### Scenario: the agents are one box
- **GIVEN** a machine with Claude Code and Codex installed, Codex used last
- **WHEN** the empty page is shown and the agents' box pressed
- **THEN** its menu SHALL list Codex, then Claude Code, and nothing else

#### Scenario: a narrow pane in a wide window
- **GIVEN** a window of 768 px with the column and the project's files open
- **WHEN** the new tab is shown
- **THEN** the field SHALL have room for the words and the boxes SHALL be two a row

#### Scenario: a late answer moves nothing
- **GIVEN** a server that names the scripts, the agents and the last file after the page appeared
- **WHEN** they arrive
- **THEN** every choice already on screen SHALL be where it was

#### Scenario: a long text has room
- **GIVEN** the new-tab field
- **WHEN** ten lines are typed
- **THEN** the field SHALL show them all without scrolling

### Requirement: NEWTAB-ARC-02 — One ordered list, the same for the same text

The rows SHALL be one ordered list built by a pure function from the text and
the context: the chats, the projects, the project's files and scripts, the open
pages, the history, the pages of Topics. The same text over the same context
SHALL give the same rows. The same thing SHALL NOT appear twice. A row that
names something already open SHALL go to it, and the new tab SHALL leave.

The rows from this device SHALL NOT wait for the server. A list that lands late
SHALL add its rows below the ones shown: the highlighted row SHALL NOT change
while the text does not.

The project the tab works in SHALL be shown on the field and SHALL be
changeable there; it decides which files and scripts are named and where a chat
is born. The project chosen SHALL be kept with the text: drawing the pane again
SHALL NOT put another one under it, nor lose the pictures pasted, and neither
SHALL choosing another project or reopening the tab.

#### Scenario: a word that names something
- **GIVEN** a chat, a project and nothing else called like the word typed
- **WHEN** the word is typed
- **THEN** the most recently used of the two SHALL be first, then asking in a new chat, then the other, then searching the web

#### Scenario: a late list does not move the choice
- **GIVEN** a text typed while the project's files are still loading
- **WHEN** the files arrive
- **THEN** the highlighted row SHALL stay the same and the files SHALL appear below

### Requirement: NEWTAB-ARC-03 — What Enter does, and what never runs by itself

Enter SHALL do the first row: a sentence or a question goes to a new chat; an
address opens; an existing file opens in the editor; a file name that does not
exist is created; the name of a page of Topics opens it; the word for the
history lists its latest entries and a row for all of it, with its filters
(the user menu has no history of its own); an empty field opens an empty chat. A `/name` command SHALL be
prepared in the composer of a new chat, not sent, however long what follows it; an
unknown `/name` is a text for the chat, a local path is an address. ⌘Enter SHALL always send the
text to a new chat.

A command SHALL run on Enter ONLY when the whole text is a script the project
declares, or when the text starts with `$` and a space (`$this->name` is a
variable in a question, not a command). A tool SHALL run only the scripts of its
own manifest: `make build` is not the `build` of `package.json`. Any other text that reads like a
command SHALL go to the chat, with running it as the second row at most. A text
of several lines SHALL NOT run.

In a tab that can only be a page (a topic's own browser window) nothing SHALL
be proposed but pages and web searches.

#### Scenario: a script of the project runs
- **GIVEN** a project that declares the script `test:unit`
- **WHEN** `test:unit` is typed and Enter pressed
- **THEN** the tab SHALL become a terminal running it

#### Scenario: a destructive command does not run
- **GIVEN** the new-tab field
- **WHEN** a command the project does not declare is typed, alone or appended to a declared one
- **THEN** the first row SHALL be the chat, and Enter SHALL send the text there

#### Scenario: a variable in a question does not run
- **GIVEN** the new-tab field
- **WHEN** `$this->name gives an error` is typed and Enter pressed
- **THEN** a chat SHALL receive it, and no terminal SHALL open

#### Scenario: a bare host navigates
- **GIVEN** the new-tab field
- **WHEN** `esempio.it` is submitted
- **THEN** the pane SHALL navigate to `https://esempio.it`

### Requirement: NEWTAB-ARC-04 — A long text can become a note of the project

For a multiline text, or one over 500 characters, the second row SHALL save it
as a `.md` note in the project's folder: a slug of its first line, suffixed
while the name is taken, never overwriting. The tab SHALL become its editor.
Without a project the row SHALL NOT show.

#### Scenario: a note is created, opened and deleted
- **GIVEN** a 600-character text in the new-tab field of a project
- **WHEN** the note row is picked
- **THEN** the tab SHALL become an editor showing the same text
- **WHEN** the note is deleted
- **THEN** it SHALL be gone from the project folder

### Requirement: NEWTAB-ARC-06 — One field from every door

⌘T, ⌘N, «+», ⌘K and ⌘P SHALL open the same field, with the same rows in the
same order for the same text. ⌘T, ⌘N and «+» SHALL open it as a tab. ⌘K, ⌘P
(limited to the files of the open projects) and ⇧⌘P (limited to the projects)
SHALL open it over the page, which stays as it is; the same key again or Escape
SHALL close it. It SHALL open empty every time, and undo SHALL give back the text
it was closed with. What is chosen over the page SHALL open in a tab of its own.

Over the page the field SHALL also list, below its rows, everything else the
text names: chats, projects, commands, files, the history, and the messages
that say it. A search of the messages that did not answer SHALL say so. Every
command of the app (theme, panels, link of the tab, forms, places of the hub)
SHALL be found by its name.

#### Scenario: no key is lost
- **GIVEN** any page with the caret in a chat
- **WHEN** ⌘T is pressed and a word typed at once
- **THEN** the field SHALL hold the whole word

#### Scenario: over the page nothing undeclared runs
- **GIVEN** the field opened with ⌘K
- **WHEN** a command the project does not declare is typed and Enter pressed
- **THEN** a chat SHALL receive it, and no terminal SHALL open
