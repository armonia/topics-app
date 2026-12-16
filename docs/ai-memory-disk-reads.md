# ai-memory serve: disk reads (card 8fbf0dc3)

Measured with `proc_pid_rusage` (`ri_diskio_bytesread`) on the `ai-memory serve` process, store ~1.4 GB (805k observations, 16.8k page versions, 18k sessions).

## Cause 1 (fixed): the file watcher
The watcher re-reads the whole wiki about every 28 s: a steady 0.9-2.8 MB/s (77 GB in 11 h). On a copy of the data: 2.7 MB/s with the watcher, 0.0 MB/s without it.

Fix (service configuration, no repo code): add `--no-watcher` to the `serve` arguments (LaunchAgent `ProgramArguments` on macOS, `ExecStart` on systemd) and restart. Undo: remove the flag and restart. After the fix the steady state is 0 B in 7 min sampled every 5 s.

## Cause 2 (open): bursts at session end
Each ended session makes the server write a summary page and a handoff. Measured on a copy of the store (own server, `--no-watcher`, port other than the real one): one synthetic session-end read about 6 MB from disk, the same with 1 or with a longer session, and 0 MB for session-start and prompt events. So the cost is per session end, not per observation. A burst of hundreds of ended sessions in minutes gives GB (observed ~2.5 GB in 7 minutes, 7475 sessions ended since 19:50 that day).

Index check (schema read with `sqlite3 -readonly`): the tables a session end touches (`sessions`, `handoffs`, `pages`, `observations`, `session_consolidation_jobs`, `page_evidence`, `links`) all have an index on the lookup columns (`idx_sessions_open_owner`, `idx_handoffs_open_recent`, `idx_pages_latest_path`, `idx_observations_session`, `idx_session_consolidation_jobs_due`, primary keys on the others), and the FTS5 triggers (`pages_fts_*`) add reads for index segment merges. I could not capture the exact SQL: it is issued by the closed binary, and `EXPLAIN QUERY PLAN` needs the statement text. No missing index was found; the 6 MB per end looks like FTS5 write amplification, which no index fixes.

Who produces the sessions: the user-level Claude Code hooks fire for every headless `claude` the app spawns (`--setting-sources user,project,local` loads the user settings, hooks included), so one-shot utility runs in temp directories each count as a session. 
### Lever applied: throwaway runs skip ai-memory
Decision (reviewer): only throwaway runs (cwd in a system temp directory) stop reporting; worktree agents and project chats keep writing.
- Repo: `applyAiMemoryOptOut` in `server/providers/claude/cli-launch.ts` sets `AI_MEMORY_SKIP=1` in the env of a spawn whose cwd is a temp directory. It is the single point, used by both the chat spawn and the one-shot spawn. Test: `server/providers/claude/ai-memory-optout.test.ts`.
- User settings: the ai-memory hook commands in `~/.claude/settings.json` already start with `[ -n "$OPENCLAW_GATEWAY_PORT" ] ||`; the same guard now also has `[ -n "$AI_MEMORY_SKIP" ] ||` (9 commands). `--setting-sources` still includes `user`.
- Undo: remove the `[ -n "$AI_MEMORY_SKIP" ] ||` part from those commands (or restore the backup of the settings file), and drop the `applyAiMemoryOptOut` calls. Note: `ai-memory install-hooks --apply` rewrites the hook commands and would drop the guard: re-add it.

## Re-index after hand edits (watcher off)
Hand edits of wiki files are no longer indexed on their own; writes through ai-memory (`write-page`, MCP, hooks) still are. To pick up hand edits, with the service stopped (macOS):

    # <ai-memory-label> is the label of the ai-memory LaunchAgent (see `launchctl list`)
    launchctl bootout gui/$UID/<ai-memory-label>
    mv "$HOME/Library/Application Support/ai-memory/db" "$HOME/Library/Application Support/ai-memory/db.old"
    ai-memory init
    ai-memory reindex
    launchctl bootstrap gui/$UID "$HOME/Library/LaunchAgents/<ai-memory-label>.plist"

`reindex` needs a freshly migrated, clean data dir: this loses what exists only in the database (sessions, observations), so keep `db.old` until the result is checked. Run `ai-memory backup` first.
