### Requirement: GITISO-03 — A cut git history is reported, never fetched by the server

A shallow clone makes git drop the commit graph, so every `--contains` walks the whole history. Once per boot the server SHALL write in its log one line for each project repository that is shallow and has at least 50 local and remote branches, with the command that restores the history. The server SHALL NOT fetch it: a repository cloned with `--depth` on purpose stays as it is.

#### Scenario: A shallow project repository with many branches
- **GIVEN** a project repository with a cut history and many branches, shared by a second project on one of its worktrees
- **WHEN** the server boots
- **THEN** the log names it once, with `git fetch --unshallow`
- **AND** its history is still cut

#### Scenario: Nothing to say
- **GIVEN** a full repository, or a shallow one with few branches, or a project folder that is gone
- **WHEN** the server boots
- **THEN** the log says nothing about it
