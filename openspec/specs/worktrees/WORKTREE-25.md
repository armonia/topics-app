### Requirement: WORKTREE-25 — A loose folder leaves with the chat or card that wrote it

A folder right under the media folder, outside the folders Topics fills itself, SHALL get an owner at the end of a turn
that wrote into it: the chat, or the card it works for, as for the evidence folder. A call that only reads (a listing, a
search, a file shown or quoted to the person) SHALL NOT make the folder the chat's. The record SHALL list the files
written since that turn started, with their date. When the owner is archived or closed the system SHALL move to the
Trash the listed files that are still as written, and the whole folder when nothing of it stays. It SHALL leave in place,
with no path rewritten: a file added or changed afterwards, what a writer showed or attached, text and prompt files, what
any chat or card cites, the writer included, what those link, a folder that another open chat or card also writes or uses
in a command, and one that a project, a running process, a launch agent or a scheduled command uses. A record that cannot
be read whole SHALL leave its folder untouched.
A file named by a scheduled job, a local
wait, the bar of a card or a waiting message SHALL stay. "Delete forever" SHALL count among the files of a chat what it wrote
in a folder it alone owns. The weight line SHALL NOT count as a citation. A chat whose folders weigh a gigabyte or more SHALL be told their weight with its evidence
folder.

#### Scenario: Archiving takes the loose folder
- **WHEN** a chat writes into a folder of its own under the media folder and is archived
- **THEN** what it neither showed nor attached SHALL be in the Trash
- **AND** what it showed or attached, and the folders of other chats, SHALL still be on disk

#### Scenario: Closing the card takes it too
- **WHEN** the chat of an open card writes into such a folder and the card closes
- **THEN** the folder SHALL be gone

#### Scenario: Scheduled work keeps what it uses
- **WHEN** a scheduled command runs a script of such a folder and the chat that wrote it is archived
- **THEN** the whole folder SHALL still be on disk

#### Scenario: Only what the chat wrote itself leaves
- **WHEN** a chat lists a folder somebody else writes, a person adds a file to a folder of the chat, and the chat is archived
- **THEN** the listed folder and the added file SHALL still be on disk
