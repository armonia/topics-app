### Requirement: KANBAN-FROZEN-ORPHAN-01 — A process Topics stopped does not stay stopped once nobody owns it

Every freeze (swap, CPU budget, heat, a `slot.ts` queueing again) SHALL be written to disk with the pid and start time of each process, and watched by a guard process of its own group. The guard SHALL send SIGCONT, to the process and to its group, when its owner dies or ten minutes have passed, only to a pid whose start time still matches. No freeze SHALL last more than ten minutes. Both servers SHALL follow these rules.

At every start and every three minutes each server SHALL look for processes that are stopped, have a dead parent and were started by Topics (the environment of a chat or of a check run, or a process seen under a chat before it detached), and continue them. Thirty seconds later a disposable one (a Playwright browser, a check or test runner) still there SHALL be closed. A process Topics did not start, and a tree a live freeze holds, SHALL NOT be touched.

#### Scenario: the freezer is killed
- **GIVEN** a tree stopped and written down by a freezer
- **WHEN** the freezer is killed and no server is running
- **THEN** the tree SHALL go on within seconds

#### Scenario: a server restarts
- **GIVEN** a stopped process with a dead parent that a chat started
- **WHEN** the server makes its first round
- **THEN** the process SHALL go on

#### Scenario: a stranger
- **GIVEN** a stopped process with a dead parent that Topics did not start
- **WHEN** the round runs
- **THEN** it SHALL receive no signal

> Born on 28/12/2026: four stopped orphans (three Playwright browsers, one `git maintenance`) held for 12 to 24 hours.
> Tests: `server/services/orphan-thaw.signals.test.ts`.
