### Requirement: TURN-CEILING-08 — The busy notice names who really weighs and says what it means

The name in the notice SHALL be that of whatever holds the most CPU of the whole computer, everything of a group counted together: Topics (its server, what the server runs for itself, short commands already gone included, and its windows), the agents of its chats and cards, a build, a check or a test run of theirs, the operating system, or a program by its own name (that of its executable, also when its path holds spaces). The pages an application shows SHALL count as that application's. One piece of agents' work SHALL be named, with its time, only when that is what weighs most. With nothing above half a core nobody SHALL be named.

The notice SHALL say what it means for whoever reads it: how many chats resume by themselves and that what they write starts at once, or how many paused jobs resume. The column has room for what weighs and until when, or for how many wait when no time was measured, whole, never cut: a press on it SHALL say the rest, how many are held first and when they go on last; the top-bar menu SHALL say it all. The chat in line SHALL say that it starts by itself, and SHALL NOT give as its time the end of a job it does not wait for.

#### Scenario: Topics itself weighs most
- **GIVEN** a browser at 55% of a core and a server that takes 60% with another 48% in short commands
- **WHEN** eight chats are in line
- **THEN** the column SHALL say «Mac busy · 8 chats waiting», never a time nobody measured, and a press «8 chats resume by themselves, your messages start at once»

#### Scenario: a small build beside a busy browser
- **WHEN** an agent's build runs while a browser weighs more
- **THEN** the notice SHALL name the browser

> Born on 30/12/2026: the notice said «Helium», at 55% of a core, while Topics took twice that and could not be named.
> Tests: `scripts/lib/usage/heat-jobs.test.ts`, `shared/machine-heat-words.test.ts`, `native/server-metering/src/machine/heat/tests.rs`, `tests/e2e/machine-heat.spec.ts`.

#### Scenario: when it goes on
- **GIVEN** a busy Mac with chats held for it
- **WHEN** the build that weighs has a past duration
- **THEN** the column SHALL say «Mac busy · build · ~4 min»
- **AND** with no estimate «Mac busy · 3 chats waiting», and a press «The chats start one at a time, when the build ends»
