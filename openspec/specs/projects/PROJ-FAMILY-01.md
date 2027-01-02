### Requirement: PROJ-FAMILY-01 — A worktree registered as a project of its own goes under its repository at boot

At boot the server SHALL give a parent, with its cards merged into the parent's
board, to a project whose folder is a git worktree of another known project. It
SHALL NOT delete any row, and SHALL leave as they are: a folder that is not a
linked worktree, a worktree of a repository that is not a project, a folder that
is no longer on disk, a project that already has a parent and one a person
detached.

#### Scenario: a worktree opened as a project
- **GIVEN** a project registered on a folder that is a git worktree of another project
- **WHEN** the server starts
- **THEN** it SHALL sit under that project

#### Scenario: a normal project
- **GIVEN** a project on a folder of its own, or on a worktree of a repository nobody registered
- **WHEN** the server starts
- **THEN** it SHALL stay as it is
