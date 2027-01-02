### Requirement: WORKTREE-25 — A loose folder leaves with the chat or card that wrote it

A folder right under the media folder, outside the folders Topics fills itself, SHALL get an owner at the end of a turn
that wrote into it: the chat, or the card it works for, as for the evidence folder. Naming a folder without writing
into it SHALL NOT make it the chat's. When the owner is archived or closed the system SHALL move to the Trash what was
written there since the owner first wrote, and the whole folder when nothing of it stays. It SHALL leave in place, with
no path rewritten: what a writer showed or attached, text and prompt files, what another chat or card cites, what those
link, what was there before the first owner wrote, a folder that another open chat or card also writes or uses in a command, and one that a
project, a running process, a launch agent or a scheduled command uses. A file named by a scheduled job, a local
wait, the bar of a card or a waiting message SHALL stay. "Delete forever" SHALL count among the files of a chat what it wrote
in a folder it alone owns. A chat whose folders weigh a gigabyte or more SHALL be told their weight with its evidence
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
