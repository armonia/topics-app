# ai-memory serve: disk reads (card 8fbf0dc3)

Measured with `proc_pid_rusage` (`ri_diskio_bytesread`) on the `ai-memory serve` process, store ~1.4 GB, ~8000 wiki pages.

## Cause
The file watcher of `ai-memory serve` re-reads the whole wiki about every 28 s: a steady 0.9-2.8 MB/s (77 GB in 11 h). On a copy of the data: 2.7 MB/s with the watcher, 0.0 MB/s without it (45 s).

## Fix (configuration, no repo code)
Add `--no-watcher` to the `serve` arguments of the service definition (LaunchAgent `ProgramArguments` on macOS, `ExecStart` on systemd), then restart the service. Undo: remove the flag and restart.

## Consequence and how to re-index
Hand edits of wiki files are no longer indexed on their own. Writes through ai-memory (`write-page`, MCP, hooks) still index. To pick up hand edits: stop the service, run `ai-memory reindex` against a clean data dir (see its `--help`), start the service.

## What is left
After the fix the steady state is ~0 B/s (7 min sampled every 5 s: no read at all). Reads still come in short bursts when many sessions end close together (summary page + handoff written per session, ~30 MB each, observed as ~2.5 GB over a few minutes of session churn). Not a scan on a missing index: the burst source is inside the ai-memory binary, so it cannot be fixed from this repo; the lever left is fewer session-end hooks per minute.
