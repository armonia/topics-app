### Requirement: CHAT-DELETE-01 — A person deletes a chat forever, with its memory and files

The chat menu (sidebar row, long press on the phone, archived rows, tab sheet)
SHALL offer «Elimina per sempre» beside «Archivia», which stays as it is. One
confirmation SHALL name the chat, say what goes and that it cannot be undone,
say how many child chats stay detached and that backups already made go when
they expire. Cancel and Esc SHALL change nothing.

The confirmation SHALL open at once and name the chat's open card, if it has
one; the files that go and the ones that stay SHALL follow, listed by name, and
nothing can be confirmed before they are. Looking for them SHALL NOT stop the
server. A file is the chat's own only when it was attached to one of its
messages, lies in its context folder, in its evidence folder or in the one its
evidence moves to when it is archived, is one of its screenshots, or was created
by a write call of its own, as the call's result proves: a file it merely names
(a download, a cited logo, another chat's photo) SHALL stay, and so SHALL one it
rewrote or cannot be proved to have created. In doubt the file stays. Each file
SHALL be listed with its folder.

A sub-agent with no chat of its own SHALL be counted by the confirmation; while
one is at work the deletion SHALL be refused, saying so, before anything is
stopped or removed. Once a person key is registered, deleting
SHALL require the person's signature. Accepted limit: without a registered
person key, a local request that poses as the interface passes.

Confirmed, the system SHALL stop a running turn and then remove the messages,
reasoning and tool calls, the attachments, voice notes and screenshots, the chat
memory, the engine session transcripts and the search entries. What leaves the
disk SHALL go to the system's Trash where there is one, else to Topics' own
(below), and SHALL NOT be erased when the Trash refuses it; the confirmation
SHALL say so. Only the session token, a secret, is erased. A file another chat or
a card also names, in a tool result, a goal, the interface state, a memory or a
system prompt too, SHALL stay, whether it is named itself or through a folder of
it below an owned root, whatever the escaping, the composition of accents or the
case; an attachment also by the name the person sees. Every table of the
database SHALL be read for this, one added later too, and a file under a
project's folder or under another chat's working or context folder SHALL stay
(a chat born as a sub-agent of this one too),
named or not (a folder that holds every folder of the app, like the home, says
nothing, and neither does the one that holds the evidence of every chat, or a
pattern that spans them all, or a plain list of them; a pattern that starts
like the chat's id or holds four characters of it in a row, a variable beside
that id, and a path that starts from the id, with its slash, SHALL keep its
evidence, under the name the folder had before the chat was archived too.
Accepted limit: the id with no slash after it, or cut short with no wildcard,
keeps nothing). A file named by something the person's machine starts on its own, a
LaunchAgent or a scheduled job of the channel engine (paused too, and its last
good copy), itself or through a pattern that spans every chat's evidence, SHALL stay, listed with that reason; when one of these is there and
cannot be read, nothing SHALL be removed, transcript and memory included: who
else names the files SHALL be read before anything goes. Accepted limit: a file cited only by a note on disk or by a script is removed;
it goes to the Trash, the system's or Topics' own, and is recovered from there. Known
limit: the images inside an HTML page that stays are not followed. A link to
nowhere SHALL be left, listed as such,
and SHALL NOT stop the deletion. What is written while the deletion runs SHALL
count too, and a watch left by a server that died SHALL be cleared at boot.
Lines other sessions add to a shared prompt history while it is rewritten SHALL
be kept. Only files the confirmation listed SHALL be removed. A general memory card SHALL be listed only
when its recorded origin is a session of this chat, unticked, and removed only
when ticked; cards with no recorded origin SHALL be counted, never guessed.

A piece that cannot be removed SHALL be named, with what is already gone and
what is still there, and the chat SHALL stay listed:
it is never reported deleted half done. The gesture is a person's only: agent
credentials, session tokens, the server's own requests and scheduled jobs SHALL
be refused, and no agent tool offers it.

Where the system has no Trash (`has_trash`: Windows, a Linux with no desktop
session and no Trash folder) the files SHALL go to `~/.topics/removed-folders`
(WORKTREE-09), in ONE entry for each chat, found by the id of the chat: a
deletion tried again, or cut short by a server that died, SHALL go on in the
same one. Each file SHALL have a name of its own in `folder`, the one it had or
with a number, and the card (`chat`, `contents`) SHALL say where it was. The
card SHALL be written, whole or not at all, before each file moves; a name on it
with no file behind is a move that never was. The entry SHALL always say
`only_here`: no round deletes it, whatever its age and on a full disk too, only
a person does. A file on another disk SHALL be copied, compared with the
original and only then taken from its place; a folder there SHALL be refused
with the reason. A link SHALL move as a link, never its target. Put back, every
file SHALL be where it was; one whose place is taken SHALL stay in the entry and
be named, and the entry SHALL go with its last file. No note of what was given
back is kept: no round takes these files. What was rewritten and not moved (the
line of a memory card in its index, the lines of a shared prompt history) does
not come back with them. The survey SHALL say `trash` for the system's Trash
only, and `ownTrash` for this one.

#### Scenario: cancel leaves everything

- **GIVEN** a chat with messages, an attachment and a memory
- **WHEN** the person opens «Elimina per sempre» and presses Cancel or Esc
- **THEN** the chat, its files and its memory are as they were

#### Scenario: what the person reads where the system has no Trash

- **GIVEN** a survey that says `ownTrash`
- **WHEN** the confirmation opens
- **THEN** it says that the files go to Topics' own Trash, that they are found in Settings › Working copies under «Removed folders», that they stay until the person deletes them, and that messages and search do not come back
- **AND** in that list the row reads «Files of a deleted chat», never as a working copy or as test files; put back, it says that every file is where it was, or which one is not

> Tests: `client/src/components/SettingsPage/agents/removedFoldersModel.test.ts`, «a row is headed by the work, never by an id»; `tests/e2e/settings-removed-folders.spec.ts`, «the files of a deleted chat say so, go back each to its place, and a place that is taken is named» and «the question before a chat is deleted says where its files wait when Topics keeps them».

#### Scenario: nothing is left after a restart

- **GIVEN** a chat with messages, an attachment, a memory and a transcript, and a second chat that shares a file
- **WHEN** the person confirms and the server restarts
- **THEN** API, search, disk and transcript hold nothing of the first chat
- **AND** the second chat and the shared file are untouched

#### Scenario: a part that will not go

- **GIVEN** a chat one of whose parts cannot be removed
- **WHEN** the person confirms
- **THEN** the dialog names that part and the chat is still there

#### Scenario: a file the chat only names

- **GIVEN** a chat that downloaded a PDF, cited a logo and named a photo another chat made
- **WHEN** the person confirms
- **THEN** the three files are still on disk

#### Scenario: named through its folder

- **GIVEN** a file the chat created, and another chat that names only its folder
- **WHEN** the person confirms
- **THEN** the file is still on disk

#### Scenario: named while the deletion runs

- **GIVEN** a deletion that has already read every row
- **WHEN** another chat names one of the files before it goes
- **THEN** that file stays

#### Scenario: a sub-agent at work

- **GIVEN** a chat with a sub-agent with no chat of its own that is working
- **WHEN** the person confirms
- **THEN** nothing is stopped or removed and the refusal says why

#### Scenario: a file another chat waits for, or keeps in its working folder

- **GIVEN** a file the chat created that another chat is waiting for, and a script it created in another chat's working folder
- **WHEN** the person confirms
- **THEN** both are still on disk

#### Scenario: a file the machine starts on its own

- **GIVEN** a script the chat created that a LaunchAgent of the person runs
- **WHEN** the confirmation lists the files
- **THEN** the script is among those that stay, with that reason
- **AND** it is still on disk after the deletion

#### Scenario: a file a scheduled job of the channel engine runs

- **GIVEN** a script the chat created that a job in the engine's `jobs.json` runs, and one no job names
- **WHEN** the person confirms
- **THEN** the first is listed among those that stay, with that reason, and is still on disk
- **AND** the second is gone

#### Scenario: the scheduled jobs cannot be read

- **GIVEN** a chat with a script it created, and a `jobs.json` cut short
- **WHEN** the person confirms
- **THEN** nothing is removed, and the answer names the file that cannot be read

#### Scenario: the evidence folder

- **GIVEN** a chat whose evidence folder holds a photo a command made and a script a scheduled job runs
- **WHEN** the person confirms
- **THEN** the photo was listed among the files that go, and is gone
- **AND** the script is listed among those that stay, and is still on disk

#### Scenario: a link to nowhere

- **GIVEN** a chat whose context folder holds a link whose target is gone
- **WHEN** the person confirms
- **THEN** the chat is deleted and the link is left and listed

#### Scenario: a child chat's working folder

- **GIVEN** a script the chat created in the working folder of a chat born as its sub-agent
- **WHEN** the person confirms
- **THEN** the script is still on disk

#### Scenario: other work while a deletion runs

- **GIVEN** a deletion in progress
- **WHEN** a confirmed mail or a scheduled run starts
- **THEN** it starts as it would with no deletion running

#### Scenario: a chat deleted where the system has no Trash

- **GIVEN** a server with no system Trash, and a chat with attachments, transcripts, a memory and a session token
- **WHEN** the person confirms
- **THEN** the files are in one entry of Topics' own Trash under the name of the chat, and the token is nowhere
- **AND** a deletion that stops half way and is tried again leaves one entry, not two
- **AND** eight days of rounds, on a full disk too, leave it whole

> Tests: `native/server-app/src/wire/chat_api/deletion/tests/own_trash.rs`, `where_there_is_no_trash_the_files_wait_in_one_entry_and_the_token_is_gone`, `a_deletion_tried_again_goes_on_in_the_same_entry`; `native/server-worktrees/tests/own_trash_chat.rs`, `no_round_deletes_the_files_of_a_chat`.

#### Scenario: the files of a deleted chat put back

- **GIVEN** an entry with two files that had the same name in two folders
- **WHEN** the owner puts it back
- **THEN** both are where they were and the entry is gone
- **AND** with the place of one taken, that one stays in the entry and the refusal names it; once the place is free it goes back too

> Tests: `native/server-worktrees/tests/own_trash_chat.rs`, `two_files_with_one_name_share_the_entry_and_both_go_back`, `a_file_whose_place_is_taken_stays_and_is_named`, `a_link_goes_in_and_back_as_a_link` (Unix).

#### Scenario: a server that dies while a chat is deleted

- **GIVEN** a card that names a file still in its place, a card half written beside a whole one, or a card cut short
- **THEN** the file in its place is left alone, the whole card is the one read, and no round deletes a file in any of the three

> Tests: `native/server-worktrees/tests/own_trash_chat.rs`, `a_move_that_never_was_is_passed_over`, `a_card_cut_short_loses_no_file`.

#### Scenario: a file of the chat on another disk

- **GIVEN** an attachment and a transcript folder on a disk that is not the one of Topics' own Trash
- **THEN** the attachment is copied whole and then leaves, and the folder stays with the reason

> Tests: `native/server-worktrees/tests/own_trash_chat.rs`, `from_another_disk_a_file_is_copied_and_a_folder_refused` (Linux).
