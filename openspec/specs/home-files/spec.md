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

After any failure of a save (no room, a process that dies) the person SHALL have the old
text whole or the new one whole. When the texts cannot be made safe first, nothing SHALL be
written, the answer SHALL say why, and what was typed SHALL stay in the editor. Tags,
permissions, dates and the other names of the file SHALL stay.

A save cut in half SHALL be finished by itself, before the file is opened again, only when
the file is certainly what that save left: a piece of the new text over the old one, never
shorter than the old, and changed in the seconds of that save. In any doubt the file SHALL
stay as it is and both texts SHALL be kept: opening the file SHALL say in one line that a
save was interrupted and SHALL show the texts beside the file as it is on the disk. Changes
typed and not saved SHALL NOT be shown as the file: the line SHALL say that they are there,
and a kept text SHALL cover them only after the person says yes. The texts SHALL go away only
when the person says so or saves that very text. A file that was moved or renamed SHALL keep
its texts; another file that got the number of one that is gone SHALL NOT show them.

A copy SHALL be made beside its place under a name of its own and SHALL take the asked
name only when it is whole. When it fails, or the name was taken meanwhile, only that
half copy SHALL go away: what somebody saved under the asked name SHALL stay, and the two
SHALL NOT be mixed. A pipe, a socket or a device SHALL NOT be copied, and the answer SHALL
say so (`special_file`). An item on another disk SHALL NOT be moved: it is copied by hand.
What a copy leaves when its process dies SHALL be removed after the next start only if it is
the very folder that was written down, never because of its name.

#### Scenario: a file thrown away and called back
- **GIVEN** a file moved to the Trash from the list
- **WHEN** the person presses «Annulla»
- **THEN** the file SHALL be back in its place, unless another took its name in the meantime

#### Scenario: the server dies in the middle of a save
- **GIVEN** a document being saved
- **WHEN** the process is killed before the write ends
- **THEN** the document SHALL open with the old text or the new one, never with pieces of both

#### Scenario: a document emptied by another program after an interrupted save
- **GIVEN** a save cut in half, and the file emptied, cut or written by another program since
- **WHEN** the person opens it
- **THEN** the file SHALL be as the other program left it, and a line SHALL lead to the text put aside

#### Scenario: a document saved while a copy fails
- **GIVEN** a folder with a pipe in it being copied to `album`
- **WHEN** somebody saves a document in `album` before the copy fails
- **THEN** the document SHALL still be there and nothing of the copy SHALL be left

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
A link with an innocent name SHALL be judged by the file it leads to. The names SHALL
come from the list the reviewer of the agents uses (`server/lib/read-paths.ts`).

A name can lie: before a text is shown, drawn or attached unasked, its content SHALL be
judged too, and a private key, a known token or a line that gives a value to a key, a
token or a password SHALL count as one. A text that only talks about passwords, or holds
an example in the place of the value, SHALL open as any other. The list of a folder SHALL
NOT read the files in it.

What Topics keeps of a file while it saves or copies it has a neutral name and may be the
text of an `.env`: it SHALL lie in the kind of folder Topics keeps for itself (RT-11,
PERMPOL-03), open to this account alone (0700, files 0600).

Topics' own credentials SHALL NOT open at all, and SHALL NOT be copied, moved, thrown
away or written from here, alone or inside a folder. The folders Topics keeps for itself
SHALL be listed by name and SHALL NOT open: not in the list, not in the file manager, not
through a link or another spelling. A search SHALL NOT start in one, and SHALL leave them,
what is in them and the links into them out of its results.

#### Scenario: a key is selected
- **GIVEN** `.ssh/id_ed25519` selected in the list
- **WHEN** the preview is drawn
- **THEN** it SHALL say that the file may hold keys and offer «Mostra il contenuto», with none of its text on the page

#### Scenario: a key under another name
- **GIVEN** a private key saved as `shopping.txt`
- **WHEN** it is selected
- **THEN** the preview SHALL say that the file may hold keys, and «Chiedi di questo file» SHALL NOT be offered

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
SHALL hold that page and nothing else of the server. A long copy SHALL NOT keep a new
file, a rename or a save waiting. While the folder does not answer, the
page SHALL say that macOS may be asking and SHALL open it by itself once the answer is yes. When macOS refuses,
the page SHALL name the permission and SHALL open its panel, one of two fixed addresses.

#### Scenario: a request nobody answers
- **GIVEN** macOS is asking whether the server may read Documents
- **WHEN** the person looks at the page and then at a chat
- **THEN** the page SHALL say that the folder is not answering yet, and the chat SHALL go on
