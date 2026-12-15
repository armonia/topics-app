-- Per-machine offload settings as one JSON document (NULL = this machine takes no offloaded work):
--   {"ssh":{"host","user","port"},"runnerSlots":N,"tunnel":{"localPort","remoteHost","remotePort"}}
-- Read by scripts/offload-broker.ts; nothing about a specific host lives in code.
ALTER TABLE machines ADD COLUMN offload_config TEXT;
