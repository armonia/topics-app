### Requirement: KANBAN-PARENT-WAIT-01 — The daily check does not call a parent idle while it waits for a declared reason

The daily check SHALL NOT count a step as `parent-idle` while its parent is in a declared wait that has not expired: a `wait_reason` whose `dispatch_deferred_until` is still ahead (an inherited red, which has no date, until it is cleared), a `blocked_by_task_id` naming a card neither done nor archived, or a `work_hold_reason`. A done parent holds its steps by neither a blocker nor a clock. Past its date, or once a turn restarted and left the reason with no window, the wait SHALL stop counting together with the `waiting` chip and the «In attesa:» note it left. Steps of the same idle parent SHALL share ONE investigation card, while each step still gets its own cure.

#### Scenario: a declared wait still running
- **GIVEN** a parent in a declared wait that has not expired, with a step past its threshold
- **THEN** the step SHALL NOT be idle and no card SHALL open

#### Scenario: the wait has expired
- **GIVEN** a parent whose dated wait is over, with the chip and the note still on it
- **THEN** its step SHALL be `parent-idle` and one investigation card SHALL open

#### Scenario: two steps under one parent
- **GIVEN** two idle steps of the same parent
- **THEN** one investigation card SHALL open, keyed by the parent

> Tests: `server/services/topics-check-parent-wait.test.ts`, `native/server-chat/parity/checks.test.ts`.
