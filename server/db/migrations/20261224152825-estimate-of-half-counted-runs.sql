-- AN ESTIMATE HELD AGAINST PART OF A RUN IS TAKEN BACK.
--
-- The work clock (20261223174736) wrote an estimate the first time it saw a card
-- at work. For a card that had been at work for a while the time is only the part
-- after that: «2 of 73 minutes, 71 less» on a run nobody saw begin. Two cases:
-- the cards already at work when the clock first ran, all seen in its first two
-- minutes, and the runs on another machine that began while this server was away.
--
-- The time worked stays. The figure itself stays too, in `task_work_marks`.
UPDATE tasks
   SET estimate_first_ms = NULL, estimate_revise_at_ms = NULL, estimate_revised_ms = NULL
 WHERE estimate_first_ms IS NOT NULL
   AND id IN (
     SELECT m.task_id
       FROM task_work_marks m
       JOIN tasks t ON t.id = m.task_id
      WHERE m.kind = 'estimate'
        AND (
          julianday(m.at) < (SELECT julianday(applied_at) + 2.0 / 1440 FROM schema_migrations WHERE name LIKE '20261223174736-%')
          OR (t.machine_id IS NOT NULL AND julianday(m.at) > julianday(t.in_progress_at) + 1.0 / 1440)
        )
   );
