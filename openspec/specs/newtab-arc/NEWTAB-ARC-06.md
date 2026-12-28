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
SHALL be found by its name, once: a page already proposed is not a command too.
Where the hub never answered its pages SHALL NOT be proposed.

The field is the only one there and holds the caret from the first frame: having
it SHALL draw no ring around it. The caret and the line under the field are the
mark, and with raised contrast that line is stronger.

#### Scenario: no key is lost
- **GIVEN** any page with the caret in a chat
- **WHEN** ⌘T is pressed and a word typed at once
- **THEN** the field SHALL hold the whole word
- **AND** the caret SHALL be in it before the app does anything else, so a slow
  machine does not leave the first letter where the person was

#### Scenario: over the page nothing undeclared runs
- **GIVEN** the field opened with ⌘K
- **WHEN** a command the project does not declare is typed and Enter pressed
- **THEN** a chat SHALL receive it, and no terminal SHALL open

#### Scenario: the caret draws no frame
- **GIVEN** the field opened with ⌘K, with the caret in it
- **WHEN** the caret leaves the field and comes back
- **THEN** no border, ring or outline around the field SHALL change
