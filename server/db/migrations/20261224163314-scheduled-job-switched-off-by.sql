-- Who switched a scheduled job off, while it is off (PERSON-SIG-16): `user` = the person, who is then the only one
-- to switch it on again. NULL = on, never switched off, or switched off before this column.
ALTER TABLE scheduled_jobs ADD COLUMN switched_off_by TEXT;
