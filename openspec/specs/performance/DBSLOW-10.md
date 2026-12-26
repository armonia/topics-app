### Requirement: DBSLOW-10 — The schedule never walks a job's history to find what is open or recent

Asking whether a job has a run open SHALL go through the partial index of the open
runs. The reads that select runs by when they closed (the failure streak of a job,
the alert for broken jobs, the pruning of old runs) SHALL be answered by an index
on that time, never by walking every run of the job or the whole table.

On 25/12/2026, over a history of 128 thousand runs, the open-run check of the
enabled jobs took 2.2 s and held the event loop on every tick of the schedule.

#### Scenario: a job with a long history and nothing open
- **GIVEN** the runs table of a job with closed runs only
- **WHEN** the plans of those reads are asked for
- **THEN** none SHALL scan the table or read the job's runs by `job_id` alone
