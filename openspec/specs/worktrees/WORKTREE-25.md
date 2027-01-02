### Requirement: WORKTREE-25 — A loose folder leaves with the chat or card that wrote it

A folder right under the media folder, outside the folders Topics fills itself, SHALL get an owner at the end of a turn
that wrote into it: the chat, or the card it works for, as for the evidence folder. A turn wrote into it when the words of
one of its commands say so, or when it used a tool that writes the file it names. Reading the folder, naming it, or
running there a program whose writes the command does not tell SHALL make the chat only a user of it: it holds the folder
while it is open and has nothing of its own in it.

When the owner is archived or closed the system SHALL move to the Trash the files that were born, and last changed,
during a turn of an owner, and the whole folder when nothing of it stays. In doubt a file SHALL stay. It SHALL leave in
place, with no path rewritten: what a person put there or changed since, what was there before, what a writer showed,
attached or spoke of, text and prompt files, what another chat or card cites, what those link, a folder that another open
chat or card also writes or uses, one that a turn still running names, and one that a project, a running process, a
launch agent or a scheduled command uses. A file named by a scheduled job, a local wait, the bar of a card or a waiting
message SHALL stay. A folder whose record of owners has a line that cannot be read SHALL stay whole, and one that a
person takes out of the Trash again SHALL NOT be taken twice. "Delete forever" SHALL NOT count these files among those of the chat. A chat whose folders weigh a gigabyte or more SHALL be told their
weight with its evidence folder.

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

#### Scenario: Looking is not writing
- **WHEN** a file appears in a folder while a chat only lists it, and that chat is archived
- **THEN** the file SHALL still be on disk

#### Scenario: What a person adds stays
- **WHEN** a person puts a file in the folder between two turns of the chat that owns it, and the chat is archived
- **THEN** the file SHALL still be on disk

#### Scenario: A folder the chat spoke of stays
- **WHEN** a chat tells the person that the videos are in a folder it wrote, and is archived
- **THEN** the videos SHALL still be on disk

#### Scenario: A turn still running holds the folder
- **WHEN** the owner is archived while the first turn of another chat names the folder
- **THEN** the folder SHALL wait for that turn
