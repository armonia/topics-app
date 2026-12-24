### Requirement: KANBAN-WORK-METER-01 — Time against estimate is one line with a dot, the same wherever it shows

A card at work, a card finished or failed with an estimate and the details of a card SHALL show the time worked against its estimate with one component: a line where the dot is now, the full mark is the estimate in force and the hollow mark is the first one. The figures SHALL read the same way: time worked, of the first estimate and the revised one, and how much is left or how much it is over. The word «revised» SHALL NOT be the only sign of a revision; the hover or the caption SHALL say when it moved and why.

The line SHALL NOT read as work done: past the estimate it goes on, dotted. Only the stretch past the FIRST estimate SHALL be amber. A wait SHALL hollow the dot and say since when and what for. Failed work SHALL have a red dot and say it failed, wherever the board puts its card back. Finished work SHALL be held against the first estimate. Without an estimate there SHALL be no line, only the time worked, and nothing SHALL be made up: no figure, and no reason why. A card handed over whose column still says in progress SHALL read as finished, not as stopped.

On one surface the time worked SHALL be written once: the band of a card at work keeps the model and the tokens.

Nothing on the line SHALL animate, and it SHALL be redrawn only when a figure or a position changes.

#### Scenario: a revised estimate
- **GIVEN** a card estimated 40 minutes and revised to 65
- **WHEN** it has worked 31
- **THEN** it SHALL read «31 di 40 → 65 min» and «ancora ~34 min», with both marks on the line

#### Scenario: past the first estimate, within the revised one
- **GIVEN** the same card
- **WHEN** it has worked 52
- **THEN** the stretch from 40 to 52 SHALL be amber, and the card SHALL NOT say it is over

#### Scenario: the card failed
- **GIVEN** a card estimated 40 minutes whose agent stopped at 18 with an error
- **WHEN** the board puts it back in Todo or in Backlog
- **THEN** it SHALL read «18 di 40 min» and «fallito», with the dot red

#### Scenario: no history
- **GIVEN** a card of a project with fewer than five finished cards
- **WHEN** it works 14 minutes
- **THEN** it SHALL read «14 min» and «senza stima», with no line

> Tests: `client/src/lib/meterReading.test.ts`, `client/src/components/Board/WorkMeter.test.tsx`, `tests/unit/work-measure-has-one-home.test.ts`, `tests/e2e/board-work-countdown.spec.ts`.
