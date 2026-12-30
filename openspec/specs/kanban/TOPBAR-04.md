### Requirement: TOPBAR-04 — The load chip appears only when there is something to do, and says what

The chip of the load on the board's bar SHALL appear only while more agents work than the computer is advised to hold. Its words SHALL be the action, in two words («Stop 2»), never an adjective about the load. How busy the computer is SHALL be one number, the larger of processor and memory, in the panel the chip opens; the core count behind the advice SHALL NOT be shown.

#### Scenario: more agents than advised
- **GIVEN** four agents at work and an advice of two
- **THEN** the chip SHALL say to stop two, and its panel SHALL say how many work, how many fit and how busy the computer is

#### Scenario: nothing to do
- **GIVEN** one agent at work and an advice of two
- **THEN** the chip SHALL NOT be on the bar

> Tests: `tests/e2e/board-topbar-legibility.spec.ts`.
