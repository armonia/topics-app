## Purpose

The files of the computer Topics runs on, in a tab: the home folder of whoever
runs the server, for the desktop app of that same machine and for nobody else.
The person's decision of 2026-12-23: the whole home folder, only from the app on
that computer; the phone, a browser and other computers keep seeing projects only.

The boundary is a second one, beside the projects' own (`resolveProjectPath`,
which writes and deletes for 47 callers) and never a widening of it.

## Requirements

### Requirement: HOME-FILE-01: A boundary of its own, on the home folder

The routes under `/api/home-files/` SHALL reach the home folder of the user that
runs the server and nothing outside it. They SHALL NOT use the project boundary,
and opening the home folder, or a file of it in a tab, SHALL NOT let the project
routes reach anything more than before. The home folder itself SHALL NOT be moved
or thrown away.

#### Scenario: a path outside
- **GIVEN** the home folder is open in the app
- **WHEN** any route is asked for a path outside it, `..` and a sibling with the same prefix included
- **THEN** the answer SHALL be 403 `outside_home`, and nothing SHALL be read or changed

### Requirement: HOME-FILE-02: Only the app on this computer, and the server decides

A request SHALL be served only when its socket comes from this machine, as the
kernel says, and not through the tunnel. No header SHALL change that answer, nor
the recovery switch `TOPICS_AUTH_OFF`. A device on the network, a paired phone of
the owner, a guest, a node and the tunnel SHALL get a refusal on every route. The
client's own test SHALL only choose which page to draw.

#### Scenario: the owner's phone
- **GIVEN** a phone paired by the owner, with headers that say it is this machine and a stolen grant
- **WHEN** it asks any of the routes
- **THEN** the answer SHALL be 403 `home_files_elsewhere`

### Requirement: HOME-FILE-03: The real path, at every call

Each call SHALL resolve links again and judge the real path. A link that leads out
SHALL be listed as a link and SHALL open nothing. An operation on an entry (rename,
move, Trash) SHALL act on the link, never on what it leads to. Showing an entry in
the file manager SHALL select it and SHALL NOT start an application.

#### Scenario: a folder becomes a link between two calls
- **GIVEN** a folder that was read a moment ago
- **WHEN** it is replaced by a link that leads out of the home folder
- **THEN** the next call SHALL be refused with `outside_home`

### Requirement: HOME-FILE-04: The Trash with an undo, and nothing overwritten in silence

Deleting SHALL move to the system's Trash. When the Trash refuses, the item SHALL
stay where it is: there is no definitive delete. The message SHALL offer an undo
when the system says where the item went. Move, rename, copy, create and undo SHALL
refuse a taken name with 409 `exists`, with the disk itself refusing it, not a check
made before. Saving SHALL refuse with `changed_on_disk` a file that changed since it
was read, and the person SHALL choose which text to keep.

#### Scenario: a file thrown away and called back
- **GIVEN** a file moved to the Trash from the list
- **WHEN** the person presses «Annulla»
- **THEN** the file SHALL be back in its place, unless another took its name in the meantime

### Requirement: HOME-FILE-05: Agents gain nothing

The routes SHALL open only with a grant, given against a request signed with the
key of the desktop app (PERSON-SIG-01): the socket of this machine and the mark of
the interface, which any local process can copy, SHALL NOT be enough. The channels
that prove the person from elsewhere (a paired phone, a passkey, an installation
with no key yet) SHALL NOT be accepted. A request with an agent's credential SHALL
be refused even beside a grant. The grant SHALL live in memory, SHALL end after
twelve idle hours and at a restart of the server, and SHALL NOT be written to disk
by the server.

#### Scenario: an agent on this computer
- **GIVEN** an agent that calls the server from this machine with the headers of the app
- **WHEN** it asks any of the routes, or asks to unlock them
- **THEN** it SHALL get a refusal, `home_files_locked` or `person_only`

### Requirement: HOME-FILE-06: Files that may hold keys

Files that may hold keys, passwords or sessions (`.ssh`, `.env`, keychains and the
like) SHALL be listed and marked. Their content SHALL NOT be shown, drawn or
attached on its own: the text SHALL open only when the person asks for that file.
A link with an innocent name SHALL be judged by the file it leads to. Topics' own
credentials SHALL NOT open at all.

#### Scenario: a key is selected
- **GIVEN** `.ssh/id_ed25519` selected in the list
- **WHEN** the preview is drawn
- **THEN** it SHALL say that the file may hold keys and offer «Mostra il contenuto», with none of its text on the page

### Requirement: HOME-FILE-07: The page of the files

The tab SHALL show the places, the folder and what is selected. The places SHALL
hold the folder of the person's projects, when most are under one, and the folders the
person pins, until taken out. The tab of a file SHALL say its name and its folder. A
folder seen before SHALL be drawn at once as it was, and brought up to date when the
disk answers. What is typed as a name SHALL NOT be corrected by the system. The columns SHALL
sort, folders first. The selection SHALL be single, multiple and by range, with the
pointer and with the keys of the system's own file manager. A folder SHALL be read
one level at a time, never walked. The search SHALL ask the system's index on macOS,
and SHALL walk for a bounded time elsewhere. A file SHALL open in a tab of its own,
in the editor of the projects. «Chiedi di questo file» SHALL open a new chat with the
file attached and SHALL NOT send anything. On Windows and Linux the page SHALL be the
same, with that system's folders, names and keys.

A folder of 10,000 entries SHALL draw its first rows within 100 ms, and SHALL keep
only the rows on the screen in the page.

#### Scenario: a folder of ten thousand
- **GIVEN** a folder with 10,000 files
- **WHEN** the person opens it and scrolls to the end
- **THEN** the rows SHALL be drawn, and no more than a screen and its margin SHALL be in the page

#### Scenario: two files with the same name

- **GIVEN** two files called README.md in two folders
- **WHEN** both are open in a tab
- **THEN** each tab SHALL say the folder its file is in

#### Scenario: from another device
- **GIVEN** the same tab on the phone
- **WHEN** it is opened
- **THEN** the page SHALL say that these files open on their own computer

### Requirement: HOME-FILE-08: The permissions of macOS

The disk SHALL be read in a thread of its own: a request of macOS left on the screen
SHALL hold that page and nothing else of the server. While the folder does not answer, the
page SHALL say that macOS may be asking and SHALL open it by itself once the answer is yes. When macOS refuses,
the page SHALL name the permission and SHALL open its panel, one of two fixed addresses.

#### Scenario: a request nobody answers
- **GIVEN** macOS is asking whether the server may read Documents
- **WHEN** the person looks at the page and then at a chat
- **THEN** the page SHALL say that the folder is not answering yet, and the chat SHALL go on
