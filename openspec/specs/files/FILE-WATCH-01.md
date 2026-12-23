### Requirement: FILE-WATCH-01 — The watcher push re-reads the file tree at most once per gap
The project file tree is a ~1 MB listing; a read caused by the filesystem watcher push SHALL start at most once every `WATCH_RELOAD_GAP_MS`, a burst of pushes collapsing into one trailing read.

#### Scenario: a push right after a read waits
- **WHEN** a push arrives 1 s after the last push-driven read started
- **THEN** the delay before the next read is the gap minus 1 s, and once the gap has passed it is 0
