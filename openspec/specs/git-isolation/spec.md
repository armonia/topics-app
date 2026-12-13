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
