### Requirement: WORKTREE-24 — Waiting in line for a worktree is not a failed launch

The worktrees of a project are created one at a time. The time a launch gives its worktree to be ready SHALL run
from when the creation of that worktree begins, never from when it was asked for. A creation that runs longer than
that time SHALL still fail the launch, which counts as an attempt of the card. A creation still waiting its turn
SHALL be given up only after three times that limit in which no other creation of the project began. A creation
given up in line SHALL never be built afterwards, and its card SHALL go back to the queue with no attempt charged,
without being parked.

#### Scenario: A long line of slow creations
- **WHEN** eight cards of one project start together and the creations together take longer than the time given to one
- **THEN** every worktree SHALL become ready in its turn and no card SHALL be charged a failed attempt

#### Scenario: A creation that is stuck
- **WHEN** a creation that has begun runs longer than the time given to it
- **THEN** its launch SHALL fail and the attempt SHALL count

#### Scenario: Waiting behind a stuck creation
- **WHEN** no creation of the project begins for three times the limit
- **THEN** a waiting card SHALL go back to the queue with no attempt charged and its folder SHALL never be created
