-- Card db80c80a: a card in Done whose delivery branch is not on main lost its work in silence. The service now
-- refuses that close; this reopens the ones already closed so their land is asked for again.
-- Cards with a landed or superseded verdict, an empty branch, or a verdict not yet known stay as they are.
UPDATE tasks
   SET status = 'review', done_actor = NULL, completed_at = NULL
 WHERE status = 'done'
   AND archived = 0
   AND delivery_branch IS NOT NULL AND delivery_branch <> ''
   AND landing_state IN ('unlanded', 'unpushed')
   AND COALESCE(delivery_files_changed, 1) <> 0;
