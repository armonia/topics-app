-- decision_markers: what marks a decision line at the end of a report, one per
-- line, so it is pinned as an open question. NULL = the built-in markers.
ALTER TABLE app_settings ADD COLUMN decision_markers TEXT;
