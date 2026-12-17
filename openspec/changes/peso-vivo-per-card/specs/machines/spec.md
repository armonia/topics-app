## ADDED Requirements

### Requirement: MACHINE-37 - Every card in flight has a live weight, sampled on the dispatcher beat, with its sampling cost measured

The server SHALL keep each local card's memory, CPU and disk rate, now and at peak, sampled on the dispatcher's 10 s beat from the process table that beat already reads, plus one disk counter read per card process. Unknown values SHALL read null, never zero. The CPU of each reading SHALL be recorded and exposed. Network is not sampled (see design).

MISURA: `bun test server/lib/card-live-weight.test.ts` green; `bun run scripts/card-live-weight-bench.ts` under 1% of the machine.

#### Scenario: memory and peak
- **GIVEN** a card read at 500 MB and then at 300 MB
- **THEN** its live weight SHALL be 300 MB with a peak of 500 MB

#### Scenario: disk rate from counters
- **GIVEN** two processes of a card whose counters grew by 6000 bytes in 2 s
- **THEN** its disk rate SHALL be 3000 B/s, and null when no counter is readable

#### Scenario: sampling cost
- **GIVEN** two readings that cost 20 and 40 ms of CPU, 10 s apart
- **THEN** the cost SHALL be 30 ms per reading, 0.3% of one core

### Requirement: MACHINE-38 - The memory reserve of a card in flight is its measured headroom, not a price

A card whose session was read SHALL reserve max(peak minus now, its measured local check burst): its current memory is already out of the kernel's available reading. An unknown burst SHALL read the median of this machine's check peaks. A card never read SHALL keep its price minus its observed check tree.

MISURA: `bun test server/services/dispatch-card-price.live.test.ts server/services/task-dispatcher-card-price.test.ts` green, and red with the live branch removed.

#### Scenario: two measured cards
- **GIVEN** two cards in flight measured at 0.5/0.6 GB and 0.55/0.9 GB (now/peak) with no local burst
- **THEN** the reserve SHALL be 0.45 GB, not 8

#### Scenario: the dispatcher starts on the measured line
- **GIVEN** a standard card priced 4 GB in flight, measured at 0.5 GB with a 0.6 GB peak, and 10.5 GB held free
- **THEN** a second card SHALL start (line 6 + 4 + 0.1), and SHALL wait when the first card is unread (line 14)

#### Scenario: the board's price learns from the session
- **GIVEN** three CLI cards whose server tree showed 0.05 GB each and whose sessions peaked at 0.7 GB
- **THEN** the board's measured price SHALL be 0.7 GB

### Requirement: MACHINE-39 - Heavy pre-review checks route to a remote queue; only checks measured light stay

With `TOPICS_HEAVY_CHECK_QUEUE` set, every pre-review check SHALL run through that command line (`{cwd}` and `{cmd}` replaced single-quoted) unless this machine measured it at or under the light line in memory AND time (`TOPICS_LIGHT_CHECK_MAX_MB`, default 512; `TOPICS_LIGHT_CHECK_MAX_S`, default 60). A check never measured SHALL go to the queue. With the variable empty every check SHALL run here as before.

MISURA: `bun test server/services/heavy-check-queue.test.ts` green.

#### Scenario: unmeasured check
- **GIVEN** a queue configured and a check never run here
- **THEN** it SHALL be routed remote, its command quoted into the template

#### Scenario: measured light
- **GIVEN** a check measured at 300 MB for 20 s
- **THEN** it SHALL stay local, and a check measured at 100 MB for 120 s SHALL go remote

### Requirement: MACHINE-40 - A check routed to the remote queue never starts its command on this machine

`runReviewChecks` SHALL execute the queue's command line in place of a check routed remote, SHALL report the declared command, and SHALL record the peak and duration of every check that ran here.

MISURA: `bun test server/services/review-checks.heavy-queue.test.ts` green; `bun run scripts/heavy-check-queue-probe.ts` exits 0 (no `bun` descendant with the queue, one without).

#### Scenario: routed remote
- **GIVEN** a check `touch ran-here` routed remote
- **THEN** the file SHALL NOT exist and the queue SHALL have received the command

#### Scenario: control
- **GIVEN** no queue configured
- **THEN** the same check SHALL run here

### Requirement: MACHINE-41 - The live weight is visible on the row of every card in progress and in the board's load gauge

`GET /api/dispatch/live-weights` SHALL return the cards measured on the last beat and the sampling cost. Each card in progress SHALL show its memory and CPU on its row (peak and disk in the tooltip), from one poll shared by the whole board. The load gauge's details SHALL show the sum over the cards in flight and the sampling cost, never a misleading "0.00%".

MISURA: `vitest run client/src/components/Board/liveWeight.test.ts` green; `tests/e2e/board-card-live-weight.spec.ts` on the CI.

#### Scenario: a measured card
- **GIVEN** a card in progress measured at 587 MB and 2.34% CPU
- **THEN** its row SHALL read "587 MB · 2.3% CPU"

#### Scenario: cost under the second decimal
- **GIVEN** a sampling cost of 0.003% of the machine
- **THEN** the gauge SHALL read "< 0.01%"
