-- Orphaned offload rounds (card 97876446). Each machine says where the jobs sent to it live and
-- how long a job folder with no live process may sit idle before the node removes it.
--   offload_root: absolute folder whose children are the job folders (NULL = cleanup off)
--   offload_orphan_after_min: idle minutes after which a job folder with no live process is an orphan
ALTER TABLE machines ADD COLUMN offload_root TEXT;
ALTER TABLE machines ADD COLUMN offload_orphan_after_min INTEGER;
