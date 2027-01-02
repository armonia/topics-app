### Requirement: KANBAN-CONFLICT-REBASE-01 — A conflict with main sends the agent to rebase, never to merge main into the branch
Every board message that sends a delivery back because it conflicts with main (land conflict, delivery conflict gate, review sweep, realign gate) and the kickoff rule that syncs with main SHALL instruct `git rebase origin/main`, and SHALL NOT instruct `git merge origin/main`, so the card history carries no merge-of-main commits.

#### Scenario: Land conflict instructs a rebase
- **WHEN** the land cannot bring main into the branch because of a conflict
- **THEN** the instruction sent to the agent contains `git rebase origin/main` and not `git merge origin/main` @covers KANBAN-CONFLICT-REBASE-01

#### Scenario: origin's main is a history of its own
- **GIVEN** `origin/main` shares no commit with the local `main` (`git merge-base` exits 1)
- **WHEN** a delivery conflicts with the local `main`
- **THEN** it is read as a conflict against the local `main`, and the instruction contains `git rebase main` and not `git rebase origin/main` @covers KANBAN-CONFLICT-REBASE-01
