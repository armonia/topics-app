//! `server/lib/task-timer-reads.ts`: the reads the dispatcher's timers run.

pub const CHILD_AGENT_COMING: &str = "'queued', 'starting', 'working'";

pub const QUEUED_ROOT_BOARDS_SQL: &str = r#"SELECT DISTINCT project_id FROM tasks
          WHERE archived = 0 AND status = 'todo' AND parent_task_id IS NULL"#;

pub const WORKING_TASKS_COUNT_SQL: &str = r#"SELECT COUNT(*) AS v FROM tasks WHERE dispatch_state = 'working' AND +archived = 0"#;

pub const OLDEST_WORKING_BOARD_SQL: &str = r#"SELECT t.project_id AS v
         FROM tasks t
        WHERE t.dispatch_state = 'working' AND +t.archived = 0 AND t.project_id IS NOT NULL
        ORDER BY t.in_progress_at ASC LIMIT 1"#;

pub const PARKED_IN_SERIES_SQL: &str = r#"SELECT id, project_id FROM tasks
            WHERE archived = 0
              AND status IN ('todo', 'in_progress')
              AND wait_since IS NOT NULL
              AND wait_since <= ?
              AND dispatch_deferred_until IS NOT NULL
              AND dispatch_deferred_until <= ?
            ORDER BY wait_since"#;

pub const UNOWNED_BACKLOG_SQL: &str = r#"SELECT id, project_id FROM tasks
            WHERE archived = 0
              AND status = 'backlog'
              AND parent_task_id IS NULL
              AND updated_at <= ?
              AND assigned_to IS NULL
              AND assigned_topic_id IS NULL
              AND blocked_by_task_id IS NULL
              AND dispatch_state IS NULL
              AND created_by IS NOT NULL AND created_by <> 'human'
              AND (unowned_alerted_at IS NULL OR unowned_alerted_at < updated_at)
            ORDER BY updated_at"#;

pub const MEMORY_WAITER_IDS_SQL: &str = r#"SELECT id FROM tasks
            WHERE dispatch_error = 'waiting-memory'
              AND dispatch_state = 'queued'
              AND parent_task_id IS NULL
              AND +archived = 0 AND +status = 'todo'"#;

pub const CHECKS_RUNNING_SQL: &str = r#"SELECT id FROM tasks WHERE checks_state = 'running'"#;

pub const CONTAINER_PARENT_SQL: &str = r#"p.status = 'backlog' AND p.dispatch_attempts = 0
                       AND p.in_progress_at IS NULL
                       AND (p.delivered_by IS NULL OR COALESCE(p.delivered_reason, '') = 'parked_children')
                       AND (p.dispatch_state IS NULL
                            OR (p.dispatch_state = 'needs_input' AND COALESCE(p.delivered_reason, '') = 'parked_children'))"#;

pub const PARKED_CHILDREN_CANDIDATES_SQL: &str = r#"SELECT p.id, p.project_id FROM tasks p
            WHERE p.archived = 0
              AND p.status IN ('backlog', 'todo')
              AND NOT (p.status = 'todo' AND p.dispatch_attempts = 0)
              AND NOT (p.status = 'backlog' AND p.dispatch_attempts = 0
                       AND p.in_progress_at IS NULL
                       AND (p.delivered_by IS NULL OR COALESCE(p.delivered_reason, '') = 'parked_children')
                       AND (p.dispatch_state IS NULL
                            OR (p.dispatch_state = 'needs_input' AND COALESCE(p.delivered_reason, '') = 'parked_children')))
              AND COALESCE(p.dispatch_state, '') NOT IN ('queued', 'starting', 'working')
              AND COALESCE(p.dispatch_deferred_until, '') <= ?
              AND EXISTS (SELECT 1 FROM tasks c
                           WHERE c.parent_task_id = p.id AND c.archived = 0 AND c.status != 'done')
            ORDER BY p.updated_at"#;
