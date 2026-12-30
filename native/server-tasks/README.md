# server-tasks

Cards of the board, their states and rules: the `tasks` entry of
`openspec/changes/server-on-rust/ownership.json`, as a library. Nothing serves it
yet, so nothing changes for who uses Topics.

```sh
cargo test  --release --manifest-path native/server-tasks/Cargo.toml
cargo build --release --manifest-path native/server-tasks/Cargo.toml
bun test ./native/server-tasks/parity
```

`TaskService::new(&connection, &ports)` runs inside `Db::read` or `Db::write`.
Parity runs `src/bin/driver.rs` on a seeded database of the real schema and
holds answers, refusals and rows to what Bun answered (`parity/*.cases.json`;
build `native/server-db` too). The dependency fields (`waitsOn`, `blockers`,
`blocking`) are Rust's own and left out. The CI only compiles this crate and runs
`cargo test`, not the parity.

## Files (73 ported, 6 not)

| file | where |
| --- | --- |
| `server/boot/tasks-router.ts` | left: boot wiring of the routes, for who wires the server (see below) |
| `server/lib/board-alias.ts` | `src/side/misc` |
| `server/lib/card-live-weight.ts` | `src/side/cards` |
| `server/lib/card-outcome-news.ts` | `src/side/cards` |
| `server/lib/card-outcome-registry.ts` | `src/side/cards` |
| `server/lib/channel-origin-cards.ts` | `src/side/cards` |
| `server/lib/chat-card-approval.ts` | `src/side/cards` |
| `server/lib/delegated-board-delete.ts` | `src/side/cards` |
| `server/lib/node-card.ts` | `src/side/cards` |
| `server/lib/proposal-cards.ts` | left: only `scripts/proposal-cards.ts` calls it |
| `server/lib/task-id-prefix.ts` | `src/side/cards` |
| `server/lib/task-timer-reads.ts` | `src/side/misc` |
| `server/lib/worktree-discard.ts` | `src/side/cards` |
| `server/services/board-actions.ts` | `src/side/misc` |
| `server/services/board-ask-routing.ts` | `src/side/runs` |
| `server/services/board-settings-row.ts` | `src/service` |
| `server/services/board-workflow.ts` | `src/side/cards` |
| `server/services/card-dedupe.ts` | `src/side/misc` |
| `server/services/card-live-sampler.ts` | `src/side/cards` |
| `server/services/card-origin-notice.ts` | `src/side/cards` |
| `server/services/card-outcome-wake.ts` | `src/side/cards` |
| `server/services/card-own-branches.ts` | `src/side/cards` |
| `server/services/card-pull-request.ts` | `src/side/cards` |
| `server/services/card-spend-cap.ts` | `src/side/cards` |
| `server/services/publish-card-branch.ts` | `src/side/cards` |
| `server/services/stuck-card.ts` | `src/side/cards` |
| `server/services/task-attempts.ts` | `src/side/runs` |
| `server/services/task-auto-model.ts` | `src/side/runs` |
| `server/services/task-auto-plan.ts` | `src/side/runs` |
| `server/services/task-diff-file.ts` | `src/side/runs` |
| `server/services/task-diff-range.ts` | `src/side/runs` |
| `server/services/task-elsewhere.ts` | `src/side/runs` |
| `server/services/task-intake.ts` | `src/side/runs` |
| `server/services/task-model-catalog.ts` | `src/side/runs` |
| `server/services/task-model-picker.ts` | dead on the server: it only takes the type `TaskPlan` (ported in `side/runs/auto_plan.rs`); the rest is called by scripts outside production |
| `server/services/task-shapes.ts` | `src/service` |
| `server/services/task-tab-persist.ts` | `src/side/runs` |
| `server/services/task-tab-teardown.ts` | `src/side/runs` |
| `server/services/task-title.ts` | `src/side/runs` |
| `server/services/task-worktree.ts` | `src/side/cards` |
| `server/services/tasks-service-types.ts` | `src/service` |
| `server/services/tasks-test-db.ts` | left: the test bench of the Bun server |
| `server/services/tasks-wake.ts` | `src/side/cards` |
| `server/services/tasks.ts` | `src/service` |
| `server/services/tasks/comments.ts` | `src/service` |
| `server/services/tasks/list-filter.ts` | `src/service` |
| `server/services/tasks/shared-card-read.ts` | `src/service` |
| `server/services/tasks/shared-children.ts` | `src/service` |
| `server/services/tasks/shared-constants.ts` | `src/service` |
| `server/services/tasks/shared-core.ts` | `src/service` |
| `server/services/tasks/shared-task-mapping.ts` | `src/service` |
| `server/services/tasks/shared-types.ts` | `src/service` |
| `server/services/tasks/shared.ts` | `src/service` |
| `server/services/tasks/status.ts` | `src/service` |
| `server/services/tasks/wait-blocker.ts` | `src/service` |
| `server/services/tasks/worktree.ts` | `src/service` |
| `server/services/worktree-task-idle.ts` | `src/side/cards` |
| `server/services/worktree-task-of.ts` | `src/side/cards` |
| `shared/agent-card-contract.ts` | `src/pure` |
| `shared/board-base.ts` | `src/pure` |
| `shared/board-contract.ts` | `src/pure` |
| `shared/board-feed.ts` | `src/pure` |
| `shared/board-parking.ts` | `src/pure` |
| `shared/board-questions.ts` | `src/pure` |
| `shared/board.ts` | `src/pure` |
| `shared/browser-keyboard-field.ts` | `src/pure` |
| `shared/card-live-weight.ts` | `src/pure` |
| `shared/task-attempt.ts` | `src/pure` |
| `shared/task-coding-models.ts` | `src/pure` |
| `shared/task-comment-ack.ts` | `src/pure` |
| `shared/task-comment-service.ts` | `src/pure` |
| `shared/task-countdown.ts` | `src/pure` |
| `shared/task-labels.ts` | `src/pure` |
| `shared/task-session-peek.ts` | `src/pure` |
| `shared/task-similarity.ts` | `src/pure` |
| `shared/task-slug.ts` | `src/pure` |
| `shared/task-title.ts` | left: only the client imports it (the server's title rule is `server/services/task-title.ts`, ported) |
| `shared/task-tool.ts` | `src/pure` |
| `shared/tray-board.ts` | left: only the client imports it |

## Ports waiting for a connection

Declared in `src/ports.rs`, faked in `src/fake`.

- `Clock`: `uuid`
  - with a default, nothing to wire: `now`
- `QueryPorts`: `owner_names`, `wait_on_person`, `agent_ask_in_thread`, `waits_line_ask`, `channel_place_of`, `project_is_paused`, `preview_of`, `preview_images_for`, `parse_checks_json`, `parse_checks_progress`, `parse_checks_ci`, `parse_review_checks`, `settle_review_approval`, `mark_reopened`, `has_fresh_agent_comment`, `note_duplicate_preview`, `derive_queue_reason`, `dispatch_signals`, `queue_cards`, `requires_from_column`
  - with a default, nothing to wire: `read_elsewhere`, `scheduled_review_minutes`, `check_stage`
- `CommentPorts`: `gate_nudge`, `promote_review_preview`, `delivery_claim_notes`
- `WritePorts`: `serialize_review_checks`, `on_checks_pass`, `known_project_paths`, `gate_land_action`, `enqueue_land`, `board_broadcast`, `on_enter_todo`, `teardown_task_browser_state`, `stop_card_processes`
  - with a default, nothing to wire: `resolve_parked_children`
- `StatusPorts`: `asks_sight_ok`, `zone_check`, `open_review_thread`, `cap_review_bounce`, `unanswered_feedback`, `report_closes_itself`, `mail_wait_hold_sql`, `is_node_child_run`, `live_agent_count`, `read_global_cap`, `read_spend_caps`, `read_checks_mem_floor_gb`, `clamp_checks_mem_floor`, `budget_share`, `mark_task_notifications_seen`, `branch_ahead`
- `WorktreePorts`: `mark_system_chat`
- `CardPorts`: `broadcast`, `record_activity`, `insert_chat_message`, `local_machine_id`, `machine_base_url`, `machine_seats`, `model_skip_ms`, `delegated_delete`, `attempts_of`, `is_chat_busy`, `session_key_of_topic`, `can_wake`, `paused_project`, `hold_until_resumed`, `post_chat`, `github_repo`, `run_command`, `queue_ejection`, `enqueue_pull_request`, `delivery_ref`, `publish_mode_of`, `published_by_origin`, `publish_delivery_branch`, `transcript_file`
- `RunPorts`: `run_git`, `list_own_commits`, `other_local_branches`, `preview_mime`, `workspace_twin_context_id`, `task_tab_context_id_of`, `is_provider_error`, `ask_image_path`, `provider_snapshot`, `codex_models`, `is_provider_held`, `provider_hold_key`, `claude_early_stop`, `claude_model_generations`, `claude_family`, `complete`, `local_files_verdict`, `mark_system_chat`, `attempt_finished`, `board_task_for_session`, `has_pending_ask`, `cancel_ask`, `ask_comment`, `ask_deliver`, `broadcast`, `destroy_browser_context`, `log`
  - with a default, nothing to wire: `now_ms`

Some of these point at code of this crate (`attempts_of` at `side::runs::attempts`,
`teardown_task_browser_state` at `side::runs::tab_teardown`): they are ports
because their signature carries no connection.

## Before switching a slice on

- **Two writers.** `ui_state` (tab state), `topics` (`move_to_project`, worktree
  binding) and `app_settings` (board settings) are written here as Bun writes them,
  and Bun or another slice writes them too. Each needs one owner.
- **Card attention** (`server/attention/card-sync`, `withCardAttention`) is not called.
- **In memory, one instance per server:** `RoutedAsks`; `CardOutcomeWake` has no timers
  of its own (call `observe`, `step`, `resume`).
- **Boot logic of `server/boot/tasks-router.ts`** to reproduce: the `taskHasBranchAttempt`
  query, the read of `delivery_commit`/`delivery_branch`, the mapping of `worktreeReady`,
  the parsing of `gh pr list` in `reviewPrMergeable`, the auto-land sweep (90 s, then every 10 min).

## Known differences from Bun

- A constraint error has code `database`, not `SQLITE_CONSTRAINT_*`; same message.
- Text cut inside an emoji gives U+FFFD or drops the character (Bun keeps the lone surrogate).
- A time without a zone is read as UTC.
- `mentions`/`media` that are JSON but not a list read as `[]`.
- A settings patch with a value of the wrong type is turned into text where Bun throws.
- `localeCompare` of `find_duplicate_groups` is approximated; alias folder entries are sorted by name.
- `TOPICS_RECURRENCE_WINDOW_DAYS` in hexadecimal is not read.
- The per-process disk counter of macOS is not ported (reads as unknown).
- Parser messages of an unreadable `gh` or classifier answer differ.
- `read_blob` holds the file in memory (10 MB at most) instead of streaming.

Small parts of files no entry owns are copied where needed (workflow columns,
channel kinds, wake windows, effort, created-by, ask classes, wait notes).

## Bun behaviour reproduced on purpose

- `parseWaitUntil("al 3/10/2026.")` is `null`: the full stop voids the date.
- `lastMessageLines(x, 0)` returns every line.
- `list` always answers `checks: null`: the projection leaves the column out.
- An agent's card with no gaps stores `created_missing = ""`, not `NULL`.
- `setLabels` rewrites the source of a label already there.
