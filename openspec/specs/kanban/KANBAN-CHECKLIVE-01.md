### Requirement: KANBAN-CHECKLIVE-01 - The card shows what each pre-review check is doing while the round goes on

While `checksState` is `running`, `checksProgress` SHALL carry `steps`: every
declared check in its order, with its name and one state. Under way: `waiting`,
`queued` (behind other gates of this machine), `running`, `frozen` (stopped under
load), each but the first with the time it began. Over: `pass`, `fail`, `unknown`
(it measured nothing), `skipped`, with how long it ran, its queue apart.

- A state SHALL be written and broadcast when the check starts, waits, resumes or
  ends, and only when it changes. `done` counts the checks that are over.
- The rows waited on GitHub SHALL read `running` from the moment the wait starts:
  GitHub gives their outcome together, so they change together.
- The drawer SHALL show the list under the title (`task-checks-live`), headed
  «Controlli prima della revisione, 2 di 3», in the place of the checks chip, whatever the
  status of the card: the round runs while the card is still in progress. Every
  row is there from the start, so a check that starts does not push down what is
  under the list; the card on the board SHALL name the check under way.
- With the verdict the list is gone: the rows of the verdict take its place.

#### Scenario: a round of three commands

- **GIVEN** a card with three declared checks, delivered
- **WHEN** the second one starts
- **THEN** the first row reads its duration with a green tick, the second for how long it has been running, the third «in attesa»
- **AND** the list keeps its height

#### Scenario: a check behind other gates

- **WHEN** a command waits for its slot
- **THEN** its row reads «in fila da 40 s», not that it is running
