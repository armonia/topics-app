## Purpose

Server-side git runs on a worktree must never reach a repo above it.

## Requirements

### Requirement: GITISO-01 — A git write on a worktree fails closed when the folder is not its own repo root

The system SHALL refuse every git write (`add -A`, snapshot, commit) the server launches on a worktree whose folder has no repo of its own, instead of letting git climb to a parent repo. A worktree with no `.git` SHALL be reported as broken by the worktree sweep, never read through the parent.

#### Scenario: A worktree without `.git` inside a parent repo
- **GIVEN** a folder with no `.git` sits inside a temporary parent repo
- **WHEN** the land carry, the turn checkpoint, the residue commit or the dirt probe runs on it
- **THEN** each one answers a refusal
- **AND** the parent repo gains no objects and no `index.lock`
- **WHEN** the subagent snapshot, the files stage-all route or the spec-id renumber amend runs on it
- **THEN** each one refuses as well, even when the parent repo is not the home directory

#### Scenario: The worktree sweep meets a worktree without `.git`
- **WHEN** the sweep probes it
- **THEN** it is logged as broken, kept, counted in the kept reasons and never reaped

#### Scenario: The spawn point stops git from climbing out of the worktree
- **GIVEN** a folder under a `worktrees` directory has no `.git` and a parent repo sits above it
- **WHEN** any server git runner launches `add`, `commit`, `reset --hard`, `merge` or `cherry-pick` there
- **THEN** git is given a search ceiling at the folder's parent and fails
- **AND** the parent repo keeps its objects, its HEAD and its working tree, with no `index.lock`
- **AND** a project folder that is a plain subfolder of a bigger repo still writes

### Requirement: GITISO-02 — A cut git history is reported, never fetched by the server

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
