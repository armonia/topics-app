-- 20261206221000-dispatch-placement.sql
--
-- Where a board's cards go first. NULL = 'cloud_first', the default since
-- 06/12/2026: a card the cloud (or a paired node) can take leaves this Mac
-- even when the Mac has room, and only native-Mac work stays here.
-- 'mac_first' keeps the old reading: a card moves only while the Mac is held
-- by its memory or resource floor.
ALTER TABLE board_settings ADD COLUMN dispatch_placement TEXT;
