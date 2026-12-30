### Requirement: KANBAN-165 — A delivery of no work goes back to the queue, not to review

When an agent delivers a card whose branch worktree is clean and holds no commit
of its own, and the delivery summary (what changed, or the decision asked) says
the work was not done, the Rust server SHALL send the card back to the queue with
the reason and the agent's own text (cut when long) on its thread, without a
review and without a question to a person. The work counts as not done when the
summary says so outright (work not done, back to the queue), or says both that
something was not done and that nothing changed. A summary that names an
analysis, another repository or work already on main, or asks to close the card,
and a delivery that carries `human_ask`, SHALL be reviewed as before.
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

#### Scenario: a part left out, a closure asked, a question

- **GIVEN** the same branch
- **WHEN** the delivery says only that a part was not done or only that nothing changed here, asks to close the card, or carries `human_ask`
- **THEN** the card goes to review

#### Scenario: the returns are spent

- **GIVEN** a card already sent back twice for this
- **WHEN** it is delivered again as not done
- **THEN** it is parked in backlog and its thread says it will not restart by itself
