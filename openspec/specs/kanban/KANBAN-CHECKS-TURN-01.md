### Requirement: KANBAN-CHECKS-TURN-01 — A round the load holds back does not hold back one that can start

Pre-review rounds waiting for the machine SHALL start in arrival order. While the load is over its ceiling, a round held by the load SHALL NOT count as waiting first for a round whose own load budget is already spent: that round can start and SHALL NOT queue behind one that cannot. The load ceiling, the budget of each round and the spacing between two releases SHALL stay as they are. When the load drops under the ceiling, the round that came first SHALL start first again.

#### Scenario: load over the ceiling, the later round has spent its budget
- **GIVEN** a load over the ceiling, a round held by it, and a second round, waiting since later, that already spent its load budget
- **WHEN** the second round asks to start its next command
- **THEN** the command SHALL start, and the first round SHALL keep waiting for the load

#### Scenario: the load drops with both waiting
- **GIVEN** two rounds waiting under a load over the ceiling
- **WHEN** the load drops under it
- **THEN** the round that came first SHALL start first

> Tests: `server/services/review-checks-brakes.turn.test.ts`.
