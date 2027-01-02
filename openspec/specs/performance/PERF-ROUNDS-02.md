### Requirement: PERF-ROUNDS-02 — A round that repeats does not read again what did not change

A round that runs by itself SHALL ask only for the rows it acts on, and SHALL NOT
ask again a question whose every input is the one of the round before.

- The beat of the dispatcher, every ten seconds, asks for the cards with the chip it
  looks for, not for the whole backlog; it reads the status of a card without its
  thread; it finds running clocks and retired runs by index.
- The audit of the deliveries, every 31 minutes, leaves a card "not on main" as it is
  while main, the branch and the delivered commit are the same ones it judged, for one
  day at most. A card with no commit is always asked again: there the audit withdraws
  an accusation. What is skipped only stays accused: it is never told as landed.
- The status of a repository that no window shows is computed once a minute at most.
- The health list, twice a minute, reads only the memory cards whose file changed its date
  or its size. A card written in the last two seconds is always read again.

On 1/1/2027, with the server at a third of a core, the beat of the dispatcher took 3.7
points of it, and the audit was at work for 12 minutes out of 31 to judge the same 109
deliveries against the same main.

#### Scenario: a backlog with no chip
- **GIVEN** a backlog of two hundred cards, none of them queued
- **WHEN** the dispatcher beats
- **THEN** none of them is read

#### Scenario: main stands still
- **GIVEN** a delivery told "not on main"
- **WHEN** the audit runs again with the same main, branch and commit
- **THEN** git is not asked about it, and it stays "not on main"

#### Scenario: main moves
- **GIVEN** a delivery told "not on main"
- **WHEN** main has a new commit
- **THEN** the next audit judges it again

#### Scenario: a project no window shows
- **GIVEN** a repository whose files keep changing, shown by no window
- **THEN** its status is computed once a minute at most, and at once when a window asks for it

#### Scenario: memory cards nobody wrote
- **GIVEN** the cards of every project, read once
- **WHEN** the health list asks for them again
- **THEN** only the files written since are read, and a card whose file is gone is not shown
