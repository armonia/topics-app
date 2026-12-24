-- Who switched a scheduled job off, while it is off (PERSON-SIG-16): `user` = the person, who is then the only one
-- to switch it on again, or to delete it. NULL = on, or never switched off.
ALTER TABLE scheduled_jobs ADD COLUMN switched_off_by TEXT;
-- Who switched off the jobs that are already off was never recorded: they are all taken for the person's.
UPDATE scheduled_jobs SET switched_off_by = 'user' WHERE enabled = 0;
