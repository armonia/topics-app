### Requirement: WORKTREE-25 — The cleanup preview answers while it is still working

The cleanup preview SHALL ask GitHub at most once per repository for the branches of that
repository (up to 200 of them in one lookup), and keep the answer until the preview ends.
When the whole preview takes more than a few seconds, `GET /api/worktrees/gc/plan` SHALL
answer with every folder listed, the ones not judged yet marked as such, and a `run` to ask
about again with `?run=` until it is gone. The verdicts SHALL be the ones of a lookup per
branch: following a preview changes nothing of what it decides.

#### Scenario: One lookup for a repository
- **GIVEN** several worktrees of one repository on branches that are not on main
- **WHEN** the preview is built
- **THEN** one lookup SHALL ask for all their branches, and no branch SHALL be asked on its own

#### Scenario: Hundreds of folders and a slow GitHub
- **GIVEN** 260 worktrees and a lookup that takes seconds
- **WHEN** the preview is asked
- **THEN** the first answer SHALL list all of them before the lookup ends
- **AND** following it SHALL end with the verdicts of a preview read in one go
