## ADDED Requirements

### Requirement: MACHINE-40 - Every card in flight has a live weight, sampled on the dispatcher beat, with its sampling cost measured

The server SHALL keep each local card's memory, CPU and disk rate, now and at peak, sampled on the dispatcher's 10 s beat from the process table that beat already reads, plus one disk counter read per card process. Unknown values SHALL read null, never zero. The CPU of each reading SHALL be recorded and exposed. A reading older than two minutes SHALL NOT count: the admission returns to the price. In-flight peaks (session and check tree) SHALL live in this one ledger. Network is not sampled (see design).

MISURA: `bun test server/lib/card-live-weight.test.ts` green; `bun run scripts/card-live-weight-bench.ts` under 1% of the machine.

#### Scenario: memory and peak
- **GIVEN** a card read at 500 MB and then at 300 MB
- **THEN** its live weight SHALL be 300 MB with a peak of 500 MB

#### Scenario: disk rate from counters
- **GIVEN** two processes of a card whose counters grew by 6000 bytes in 2 s
- **THEN** its disk rate SHALL be 3000 B/s, and null when no counter is readable

#### Scenario: a stale reading
- **GIVEN** a card last read 121 s ago
- **THEN** the admission SHALL see no live weight for it

#### Scenario: sampling cost
- **GIVEN** two readings that cost 20 and 40 ms of CPU, 10 s apart
- **THEN** the cost SHALL be 30 ms per reading, 0.3% of one core

### Requirement: MACHINE-41 - The memory reserve of a card in flight is its measured headroom, not a price

A card whose session was read at least three times (and not longer than two minutes ago) SHALL reserve max(peak minus now, the peak of its completed check rounds, else the round in flight): its current memory is already out of the kernel's available reading. An unknown burst SHALL be the median of this machine's check peaks, never under the 4 GB floor, and the card's price when none is recorded: never zero. A card of a board with no local check (in a worktree or not, declared checks or none, and not flagged heavy) SHALL never read those check peaks: with no weight measured for its board, its unknown burst is the price of the agent alone. A card read fewer than three times, or not at all, SHALL keep its price minus its observed check tree, as before.

MISURA: `bun test server/services/dispatch-card-price.live.test.ts server/services/task-dispatcher-card-price.test.ts` green, and red with the live branch removed.

#### Scenario: two measured cards
- **GIVEN** two cards in flight measured at 0.5/0.6 GB and 0.55/0.9 GB (now/peak) with a 0.05 GB measured check burst
- **THEN** the reserve SHALL be 0.45 GB, not 8

#### Scenario: a board with no local check
- **GIVEN** a card in flight measured at 0.5/0.6 GB, no check round of its own, a board whose checks are all CI evidence and not yet weighed, and 5 GB check peaks recorded on this machine
- **THEN** it SHALL reserve the price of a card with no local check, not 5 GB

#### Scenario: a worktree board with no declared check, card already measured
- **GIVEN** a card in flight read at least three times, on a worktree board that declares no check and is not yet weighed
- **THEN** it SHALL reserve the price of the agent alone, not the 4 GB floor

#### Scenario: too few readings
- **GIVEN** a card read once or twice, on a worktree board with no declared check
- **THEN** it SHALL reserve its full price, not 0 GB

#### Scenario: the dispatcher starts on the measured line
- **GIVEN** a standard card priced 4 GB in flight, measured at 0.5 GB with a 0.6 GB peak, and 10.5 GB held free
- **THEN** a second card SHALL start (line 6 + 4 + 0.1), and SHALL wait when the first card is unread (line 14)

#### Scenario: the board's price learns from the session
- **GIVEN** three CLI cards whose server tree showed 0.05 GB each and whose sessions peaked at 0.7 GB
- **THEN** the board's measured price SHALL be 0.7 GB

### Requirement: MACHINE-44 - The live weight is visible in the panel of every card in progress and in the board's load gauge

`GET /api/usage/live-weights` SHALL return the cards measured on the last beat and the sampling cost. The panel of a card in progress SHALL show its memory (session plus pre-review check tree, the checks named in the hover) and its processor, from one poll shared by the whole board; the card's face SHALL NOT. The load gauge's details SHALL show the sum over the cards in flight and the sampling cost, never a misleading "0.00%".

MISURA: `vitest run client/src/components/Board/liveWeight.test.ts` green; `tests/e2e/board-card-live-weight.spec.ts` on the CI.

#### Scenario: a measured card
- **GIVEN** a card in progress measured at 587 MB and 2.34% CPU
- **THEN** its panel SHALL read 587 MB of memory and 2.3% of processor

#### Scenario: cost under the second decimal
- **GIVEN** a sampling cost of 0.003% of the machine
- **THEN** the gauge SHALL read "< 0.01%"

#### Scenario: the check tree is part of the card
- **GIVEN** a card whose session holds 587 MB while its pre-review check tree holds 1024 MB
- **THEN** its panel SHALL read the sum (1.6 GB) once, and the hover SHALL name the checks' share and peak; a GB SHALL be 1024 MB everywhere
