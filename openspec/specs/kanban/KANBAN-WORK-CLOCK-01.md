### Requirement: KANBAN-WORK-CLOCK-01 — A card's time is true while it works, and its estimate can be missed

The time an agent worked on a card SHALL be right at any moment, for every reader of the card: what is booked plus the stretch still open. It SHALL be booked at least once a minute while the turn is open, on this machine and for a run on another one, so a card on its first turn never reads zero for its whole length. Booking SHALL NOT touch the card's last update. A stretch thrown away SHALL be told to every open window at once, and a window SHALL stop counting when the clock stops.

What is not work SHALL NOT count: a question or a permission waiting for a person, a command frozen for load, the queue of another machine, hours this machine slept or was off. A run on another machine that went on while this server was away SHALL count whole; a run whose end is seen late SHALL count up to its last sign of life. When a wait ends the time SHALL go on from where it stopped, and every stop and restart SHALL leave a mark with the work done by then and the reason. A question open when the server restarts SHALL keep holding the clock of a turn that is taken up again. A server that stepped down SHALL NOT stop the clock of a card another server runs.

The estimate SHALL be written once, when the first turn starts, from the closed cards of the project as they are then, and SHALL never be rewritten. It SHALL be revised at most once, at three quarters of the first figure, and the revision SHALL leave a mark with its time and reason. Past the figure in force the card SHALL say by how much it is over. A card that worked before its estimate was written SHALL have none, and nothing SHALL be made up. A run that had begun before its time was first counted SHALL have none either: its time is a part of it. A sub-agent SHALL keep the estimate it was born with.

The estimate SHALL only be shown: no rule of the dispatcher, of the queue or of an alert SHALL read it.

#### Scenario: a card on another machine
- **GIVEN** a card whose run is on another machine and reports that it works
- **WHEN** three minutes pass
- **THEN** the card SHALL read three minutes, with the run still open

#### Scenario: a question in the middle of a turn
- **GIVEN** a card that worked four minutes and asks a question
- **WHEN** the answer comes after forty-six
- **THEN** the card SHALL read four minutes, and SHALL go on from there

#### Scenario: the machine slept with a window open
- **GIVEN** a card that worked two minutes, shown in a window
- **WHEN** the machine sleeps five hours and wakes
- **THEN** the window SHALL read two minutes, without waiting for another change of the card

#### Scenario: past the estimate
- **GIVEN** a card estimated 40 minutes and revised to 65
- **WHEN** it has worked 83
- **THEN** it SHALL say it is 18 minutes over, and the 40 and the 65 SHALL NOT change

#### Scenario: other cards close meanwhile
- **GIVEN** a card at work with its estimate
- **WHEN** twenty longer cards of the project close
- **THEN** its estimate SHALL NOT change

> Tests: `shared/work-measure.test.ts`, `server/services/tasks/work-clock.test.ts`, `server/services/task-dispatcher-work-clock.test.ts`, `client/src/lib/durationFormats.test.ts`, `client/src/lib/boardTasksStore.test.ts`, `tests/integration/migration-20261223174736-task-work-clock.test.ts`, `tests/unit/estimate-is-only-shown.test.ts`.
