### Requirement: DBSLOW-09 — Person stats and open runs never read the history

The all-time sums behind the stats of a person SHALL be answered by indexes that
cover every column they name, so that the content of a message is never read to
count it. Every read of the runs still open (the sweep of commands, the sweep of
agents, the count against the concurrency cap) SHALL go through the partial index
of the open runs, never through the run history. The numbers SHALL be the ones
the rows hold.

On 23/12/2026, over the day after the previous database cure, the stats of the
people list held the event loop up to 7.1 s and the running runs up to 6.7 s,
eight times.

#### Scenario: an author with heavy messages
- **GIVEN** prompts and replies carrying 200 KB each
- **WHEN** the plans of the person's stats are asked for
- **THEN** each table access SHALL use a covering index, with the same numbers as the rows hold

#### Scenario: a long run history
- **WHEN** a tick and the two sweeps of the schedule run
- **THEN** no read of the open runs SHALL scan `scheduled_job_runs`
