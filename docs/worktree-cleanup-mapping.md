# Worktree and finished-session cleanup: which Topics service does what

External cleanup scripts that predate this are replaced by services already inside the server.
Nothing is duplicated; the only new piece is the finished-chat archive.

| External job | Topics service |
|---|---|
| Prune merged or abandoned worktrees | `worktree-gc.ts`, `worktree-gc-passes.ts` (cap per project, merged foreign worktrees), `worktree-gc-runner.ts` (schedule) |
| List concluded worktrees | `worktree-gc-dryrun.ts` (preview of a pass: what it would do and why), `worktree-summary.ts` |
| Finish work: save residue, free the checkout | `worktree-residue.ts` (uncommitted work saved on the branch), `worktree-archive.ts`, `archive-topic.ts` |
| Dedup clones of the same repo | `worktree-root-gc.ts`, `worktree-root-pass` (disk scan, orphan registration, quarantine), `worktree-slim.ts` (size) |
| Idle worktrees of finished tasks | `worktree-task-idle.ts` |
| Close sessions that declared themselves finished | NEW `finished-session-archive.ts`: archives quiet chats whose last message matches a phrase from Settings > Worktrees (defaults included; the value `off` disables it), through `archive-topic.ts` |

Line-by-line equivalence with the external scripts was not proven: their sources are not in this repository.
