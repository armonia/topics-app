### Requirement: AUTO-02 — Un workflow è un'automazione a passi
An automation MAY run a workflow: up to 12 steps, each an agent turn or a command, run one after the other in one round. A step that does not end well SHALL end the round and nothing after it SHALL run. A round SHALL keep its own copy of the steps. A command lost with the machine SHALL NOT start the workflow again from the first step. While a round of a workflow is open, «run now» SHALL be refused.

#### Scenario: Run now beside a stopped round
- **WHEN** a round is stopped on an ok and somebody asks to run the workflow now
- **THEN** the request is refused and no step runs twice

#### Scenario: Steps in order
- **WHEN** the first step of a round ends well
- **THEN** the next one starts in the same round, and the detail shows which steps are done, which is running and which are to come
