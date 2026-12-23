## ADDED Requirements

### Requirement: MACHINE-70 - A card is admitted on its predicted weight, not on an equal seat

The dispatcher SHALL price a card at its measured memory peak when one of at least 64 MB is kept, else at the price of its kind of work: native engine 1 GB, CLI 4 GB, heavy 6 GB. A node's free seats SHALL be its free memory over its reserve divided by that price, still bounded by the step per reading and the safety ceiling.

MISURA: `bun test server/services/dispatch-overflow.cpu-brake.test.ts server/services/dispatch-fleet-plan.simulation.test.ts` green, and `bun test server/services/task-dispatcher-overflow-steal.test.ts` red when the card price is not passed to the placement.

#### Scenario: a native card fits where a CLI card does not
- **GIVEN** a node with a fresh reading and 4 GB of free memory plus one CLI price plus two native prices
- **THEN** it SHALL offer one seat to a CLI card and two to a native card

#### Scenario: a measured peak wins over the kind
- **GIVEN** a CLI card with a measured peak of 1500 MB
- **THEN** its predicted weight SHALL be 1500 MB

### Requirement: MACHINE-71 - One round caps the cards it sends to each machine, not to the whole fleet

A dispatcher round SHALL send at most `OVERFLOW_MAX_PER_ROUND` cards to each machine, and SHALL keep sending to the other machines with a free seat in the same round.

MISURA: `bun test server/services/task-dispatcher-overflow.test.ts` green, and red with one cap for all machines.

#### Scenario: two machines with room
- **GIVEN** five queued cards, a PC and a cloud with free seats, and a full Mac
- **THEN** one round SHALL send two cards to the PC and two to the cloud

### Requirement: MACHINE-72 - A queued card the dispatcher placed moves to a machine with room

A card the dispatcher placed (`overflowedAt` set) that waits at least 10 minutes on a machine that cannot start it (full, cloud pace, or the node's own queue) SHALL move to another eligible machine with a free seat and keep away from the one it left for 30 minutes. A card a person pinned SHALL never move by itself.

MISURA: `bun test server/services/task-dispatcher-overflow-steal.test.ts` green, and red on the base.

#### Scenario: a full PC
- **GIVEN** a card the dispatcher placed on a full PC 11 minutes ago, and a cloud with a free seat
- **THEN** the card SHALL move to the cloud

#### Scenario: too early
- **GIVEN** the same card placed a moment ago
- **THEN** it SHALL stay on the PC

#### Scenario: a person's pin
- **GIVEN** a card a person pinned to the full PC
- **THEN** it SHALL stay on the PC

#### Scenario: the cloud's pace
- **GIVEN** a card the dispatcher placed on the cloud, held by the cloud's pace, and a PC with a free seat
- **THEN** the card SHALL move to the PC

#### Scenario: a run queued on the node
- **GIVEN** a run the node reports as queued 11 minutes after it was sent, and a cloud with a free seat
- **THEN** the run SHALL be cancelled on the node and the card SHALL start on the cloud, keeping away from the node

### Requirement: MACHINE-73 - One fleet round keeps every budget, frees delivered seats and starts the most urgent card first

A fleet round SHALL never place more predicted weight than a machine's budget, nor more cards than its ceiling. A delivered card SHALL hold nothing. Queued cards SHALL go by board priority (higher first), then age; a card that does not fit SHALL NOT hold back a lighter one. No unpinned card SHALL stay queued while an eligible machine has room.

MISURA: `bun test server/services/dispatch-fleet-plan.simulation.test.ts` green.

#### Scenario: three machines and twenty cards
- **GIVEN** three machines and twenty cards of different weight over eight rounds with deliveries
- **THEN** no machine SHALL exceed its memory budget, and no card SHALL stay queued while another eligible machine has room

#### Scenario: a delivery frees the seat
- **GIVEN** three one-card machines all at work and seventeen cards queued
- **WHEN** one card delivers
- **THEN** the next round SHALL start one queued card

#### Scenario: urgency
- **GIVEN** a priority 4 card queued after priority 1 and 2 cards
- **THEN** it SHALL start first
