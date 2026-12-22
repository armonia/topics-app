# The scheduled review lists every request of the card

## Why
A card said "decide and write it in the PR" about a technical choice. The pull request merged with no description and no review noticed. The delivered requirement covered the initial waiting state, and nobody asked what happens when the wait ends. The automatic checks only verify that the written requirement has a test.

## What changes
- The review prompt asks one line per request (done, not done, discarded, with proof), the reason of a choice the card asked for, and the test of the way out of a new waiting state.
- Only what blocks sends back; anything else is listed as minor.
- The reviewer is given the pull request body, which it could not see before.
- Note and reason are kept up to 4000 characters instead of 400.

Requirement: KANBAN-REVIEW-REQUESTS-01.

## Out of scope
New CI checks, new tables, spec-flow changes.
