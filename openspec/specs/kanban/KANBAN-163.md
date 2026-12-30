### Requirement: KANBAN-163 - A delivery already on main closes its card instead of opening a second pull request

When a card goes to review and a pull request of its branch, merged into the default branch, has the branch's current tip as its head, the board SHALL NOT open another pull request and SHALL close the card as done, telling the delivering agent that there is nothing to deliver. A squash merge leaves the branch's commits off main, so those commits alone SHALL NOT count as work still to deliver. A card reopened after that merge, or with open steps, SHALL stay open. Both servers SHALL answer the same.

#### Scenario: a branch merged by squash
- **GIVEN** a card whose branch was squash-merged into main through a pull request
- **WHEN** the card is delivered to review
- **THEN** no pull request SHALL be created and the card SHALL be done
