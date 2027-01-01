### Requirement: PERF-ROUNDS-01 — Heavy rounds nobody waits for go one at a time, and not while a person is at work

The rounds that repeat by themselves and read or remove many files SHALL take
turns: two of them SHALL NOT run together, at the start of the server or later.
They go in the order they asked, and one that fails leaves its place to the
next. A round SHALL wait while a person is using Topics, for ten minutes at most,
the time spent in line included. The
checkouts left by the process before SHALL be removed one per turn, starting
four minutes after the start.

On 1/1/2027, in the quarter of an hour after an update, the server used half a
core on average and touched four and a half: the sweep of old checkouts started
with the first request, while the windows were connecting again.

#### Scenario: two rounds due together
- **GIVEN** two heavy rounds due at the same moment
- **THEN** the second starts when the first has ended

#### Scenario: a person at work
- **GIVEN** a person who pressed a button or wrote less than twenty seconds ago
- **WHEN** a round is due
- **THEN** it waits for the person to pause; after ten minutes it runs all the same

#### Scenario: a review at work
- **GIVEN** a review that opened its checkout after the start of the server
- **WHEN** the checkouts left behind are removed
- **THEN** its checkout stays, also when it has the name of one left behind

#### Scenario: checkouts left behind
- **GIVEN** several checkouts left by the process before
- **WHEN** they are removed
- **THEN** each one is a turn of its own, and a checkout asked for meanwhile waits for one removal, not for all
