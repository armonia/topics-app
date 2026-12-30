### Requirement: KANBAN-165 — A delivery of no work goes back to the queue, not to review

When an agent delivers a card whose branch worktree is clean and holds no commit
of its own, and the delivery summary (what changed, or the decision asked) says
the work was not done (not done, nothing changed, back to the queue), and names
no analysis, other repository or work already on main, the Rust server SHALL send the card back to the queue with
the reason on its thread, without a review and without a question to a person.
After two such returns the next one SHALL park the card in backlog and say so.
Any other delivery without commits SHALL stay as it was.

#### Scenario: the work was not done

- **GIVEN** a card in progress on a clean branch with no commit of its own
- **WHEN** its agent delivers it saying the work was not done
- **THEN** the delivery is refused, the card is queued with the reason, and no review starts

#### Scenario: an analysis with no commit

- **GIVEN** the same branch
- **WHEN** the delivery describes an analysis, work in another repository or work already on main
- **THEN** the card goes to review

#### Scenario: the returns are spent

- **GIVEN** a card already sent back twice for this
- **WHEN** it is delivered again as not done
- **THEN** it is parked in backlog and its thread says it will not restart by itself
