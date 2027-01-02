### Requirement: CMDRUN-08 — An agent still learns the outcome of a run the list has dropped

The list keeps only the latest ended runs, across every project of the machine.
`GET /api/sessions/:sessionKey/scripts/:id/output` and `…/:id/wait` SHALL answer
for a run that has left it with the remembered status and exit code, and with the
log still on disk. Without a log they SHALL say that only the outcome is known.
The answer SHALL stay scoped as before: not to another project, and never for a
person's or a scheduled job's run. The log of a remembered run SHALL survive a
restart for as long as a listed one does (7 days).

#### Scenario: a run without wake, read after eleven other endings
- **GIVEN** a chat started a command without wake and it ended with exit 3
- **AND** eleven runs of other projects ended after it
- **WHEN** the chat calls `read_process_output` or `wait_for_process`
- **THEN** it gets status `error`, exit code 3 and the log of the run
- **AND** a chat of another project still gets 404

#### Scenario: a run that leaves the list while the chat waits on it
- **GIVEN** a list full of runs that still owe a wake, and a chat in `wait_for_process` on a run without wake
- **WHEN** that run ends
- **THEN** the wait returns within seconds with its status, its exit code and its whole log
