### Requirement: KANBAN-AGENT-WAIT-01 — An agent's repeated waits grow through 15 min, 1 h, 6 h, 24 h and park only when that ladder is spent and repeated

A wait the agent declares with `wait_for_condition` costs a whole turn each time its window expires. The window for the Nth consecutive wait on the same reason SHALL be 15 min, 1 h, 6 h, 24 h and then 24 h again (`AGENT_WAIT_WINDOW_MINUTES`); the card SHALL stay in `todo` meanwhile. Only the wait after that ladder is spent and its top rung repeated (`AGENT_WAIT_STREAK_CAP` = 5, so the sixth) SHALL park the card in `backlog` with `waited_out` and ask a person. A machine wait keeps its own wider cap (`WAIT_STREAK_CAP`). This replaces the "second consecutive wait" cap of KANBAN-92, which card 3c348ab4 had already removed from the code.

The identity of a wait's reason SHALL ignore dates, versions and counters, so restating the same wait with today's date does not restart the count. A reason naming its own date ("ricontrollo dal 22/12") SHALL sleep once until that date. A date is `d/m`, `d/m/y` or `d.m.yyyy`; a dotted `X.Y` without a four-digit year ("passa al 4.8") is a version and SHALL NOT be read as a date.

#### Scenario: the ladder, then the park
- **GIVEN** an agent declaring the same wait six times, each after the previous window expired
- **THEN** the windows SHALL be 15 min, 1 h, 6 h, 24 h, 24 h, and the sixth declaration SHALL park the card in `backlog` with `waited_out`

#### Scenario: a dated wait
- **GIVEN** a wait with the reason "ricontrollo dal 22/12" declared on 20/12
- **THEN** the card SHALL resume once, on 22/12

#### Scenario: a version is not a date
- **GIVEN** a wait with the reason "passa al 4.8"
- **THEN** the wait SHALL get the window of the ladder, not 4 August

> Tests: `server/services/tasks.test.ts`, `server/services/tasks.machine-requeue.test.ts`, `server/services/tasks.wait-reworded.test.ts`.
