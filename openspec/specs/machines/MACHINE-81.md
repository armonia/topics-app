### Requirement: MACHINE-81 - Opt-in reaper of orphaned processes

With the `processReaper` setting's `enabled` false (the default) the server SHALL signal no process. When enabled it SHALL, every few minutes, send SIGTERM (then SIGKILL after a grace period) to: (A) at most 10 processes per pass of the same user, reparented to init, older than `leftoverMinAgeMinutes` (default 120), idle under `leftoverMaxCpuPercent`, whose working directory no longer exists; (B) when swap stays above `swapPercent` (default 85) for `strikes` (default 3) consecutive passes, at most one process per pass matching `devServerPatterns`, above `footprintMb` (default 6144) and with no established TCP connection. It SHALL never target this server or its ancestors, a process Topics tracks or its descendants, a process listening on a port Topics knows, another user's process or a system binary; an unreadable fact SHALL keep the process. With `dryRun` it SHALL only log.

MISURA: `bun test server/lib/process-reaper.test.ts server/services/process-reaper.test.ts` green.

#### Scenario: a dev server left by a deleted worktree
- **GIVEN** the reaper enabled and an idle process with ppid 1, three hours old, whose cwd was deleted
- **THEN** it SHALL be signalled, and a process Topics tracks in the same state SHALL not
