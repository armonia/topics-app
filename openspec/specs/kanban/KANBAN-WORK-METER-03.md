### Requirement: KANBAN-WORK-METER-03 — A card shows what a glance can act on; the rest is one step away, and each fact has one place

On its face a card SHALL show its time against its estimate, its steps counted apart from time, how many sub-agents work for it, its context only from 70% of the window, and its attempt from the second. What nobody acts on at a glance (tokens, memory, processor, when it started) SHALL be in the card's panel, one figure per line, with the exact context and the model.

A state SHALL be said once. The line says that the work is stopped or failed; a chip beside it SHALL say only why, and the reason of a failure SHALL be printed under it.

Work taken up again after its agent had stopped SHALL show a cut on the line where it had stopped, and its time SHALL go on from there. A wait inside a turn SHALL NOT be a cut.

A sub-agent SHALL show the same line in its chat, in the panel of the card it works for, in the list of agents and in the bell. Where there is only text (a tab's tooltip, the menu bar) the same sentence SHALL be used. No other part of the interface SHALL compute or word an estimate.

A duration SHALL be written in one shape everywhere: «42 s», «7 min», «7 min 05 s», «1 h 02». Tenths SHALL stay only inside a single action of the chat. How long ago something happened is an age, not a duration, and keeps its own.

#### Scenario: a session at 30% of its context
- **GIVEN** a card at work whose session fills 30% of its window
- **WHEN** the board shows it
- **THEN** its face SHALL NOT show the context, and the hover of its line and its panel SHALL say 30%

#### Scenario: a card that failed
- **GIVEN** a card whose agent stopped with an error
- **WHEN** the board shows it
- **THEN** the word «fallito» SHALL be on it once, on the line, with the reason under it

#### Scenario: a second attempt
- **GIVEN** a card whose first agent stopped at 9 minutes, now at work again
- **WHEN** it has worked 14 minutes
- **THEN** it SHALL read 14 minutes, «2° tentativo», with a cut on the line at 9

> Tests: `client/src/components/Board/WorkMeter.test.tsx`, `client/src/lib/meterReading.test.ts`, `server/services/tasks/work-clock.test.ts`, `tests/unit/work-measure-has-one-home.test.ts`, `tests/e2e/board-work-countdown.spec.ts`, `tests/e2e/board-card-live-weight.spec.ts`.
