### Requirement: KANBAN-FULL-DISK-01 - A queue held by a full disk says what the removed folders take

Where the system has no Trash, the folders Topics removes stay in its own (`~/.topics/removed-folders`), and
the ones holding files found nowhere else wait there until a person decides, so they can be what fills the disk.
When the disk floor holds the queue and the sizes written on those entries add up to at least 0.1 GB, the
sentence of the floor SHALL also say how much they take and that they are in Settings, Working copies, under
«Removed folders», and the verdict SHALL carry the number (`removedFoldersGB`, up to the admission the page
reads). Below that, and with nothing in there, the sentence SHALL stay word for word the one without. The
number SHALL be read only once the disk is short, never on a round with room.

#### Scenario: a short disk with removed folders
- **GIVEN** free disk under `worktree_disk_floor_gb` and 4.2 GB in Topics' own Trash
- **THEN** the sentence SHALL end saying the removed folders take 4.2 GB and where they are
- **AND** with nothing in there it SHALL be the sentence of the floor alone
- **AND** with room on the disk the Trash SHALL NOT be read

> Tests: `native/server-capacity/src/capacity/resource_block.rs`, `a_short_disk_says_what_the_removed_folders_take`.
