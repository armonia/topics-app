# server-system-around

Licence, what leaves the machine, secret custody, integrations and housekeeping of the Topics server, in Rust: the `system-around` entry of `openspec/changes/server-on-rust/ownership.json` (140 files). A library only: nothing is mounted in `server-rs` and nothing is on.

`cargo test` for the Rust tests; `./parity.sh` for Bun against Rust on the same inputs (needs `bun install` at the root).

## Still to be connected

Each area declares in `src/<area>/ports.rs` what it needs from other cards; the tests use fakes.

- `security`: `AtomicWrite`, `Grants`, `Orgs`, `NodeRevoker`, `BoardTasks`, `Notifications`, `ProfileSource`, `ModelUpstream`
- `integrations`: `FollowModels`, `FollowWindows`, `Git`, `ReleaseHost`, `IntegrationHost`, `PrReviewDeps`, `CheckRunner`, `CollisionRules`, `PauseChannels`, `PauseDelivery`, `AnswerRows`, `AskDecoder`, `GoalsStore`, `Triage`, `Sentences`, `Translator`, `BridgeRules`
- `processes`: `ProcessTreePort`, `ShellTextPort`, `CommandFilesPort`, `FramePort`, `MemSignalPort`, `LedgerPort`, `FreezerProcesses`, `ResumeRulesPort`, `UsagePort`, `NodeClientPort`, `SessionPidsPort`, `TopicsTerminalsPort`, `FreezerWorld`
- `housekeeping`: `ProjectWatchHost`, `PaneStore`
- `product`: `PlanRules`, `ProjectIds`, `PaneKeys`, `ProjectFamily`, `ProjectDirSources`, `ViewsShared`, `HubHost`, `PaneHost`, `LoginHost`

Routes with a handler and no `Slice`: `product::plan_store::handle` (owns `PLAN_TABLES`), `integrations::goals_routes::handle`, `product::browser::route_login_done`, `security::public_profile`; the model proxy has its own listener, and so has `security::external_proxy` (the Claude Code sessions opened outside Topics: `external-proxy.ts` and its CA and trust files).

Writers to decide before switching on: `security::identities`, `security::revocation`, `integrations::model_follow::apply_follow` and `integrations::retry_ceiling` write tables that Bun also writes. They work on the connection they are given; `Db::write` of `server-core` refuses them today.

## Left in place (4)

| TypeScript | Why |
| --- | --- |
| `server/lib/native-file-tree.ts` | `native/server-files` already serves the native walker |
| `server/pty-bridge.mjs` | the daemon already exists in Rust (`desktop-tauri/pty-bridge`); the `.mjs` is the fallback of a checkout with that switch off (the two daemons were not compared here) |
| `server/services/external-proxy.harness.ts` | test harness of Bun's `external-proxy` tests; `tests/external_proxy.rs` has its own fakes |
| `server/services/swap-freeze.world.ts` | the fake world of Bun's tests, not server code |

## Not translated: nothing to translate (3)

| TypeScript | Why |
| --- | --- |
| `server/assets/rrweb.min.d.ts` | type declarations only |
| `server/lib/native-addon.ts` | loads the Node addon, which a Rust server does not have |
| `server/lib/sh-modules.d.ts` | type declarations only |

## Ported (133)

| TypeScript | Rust (`src/`) |
| --- | --- |
| `server/file-change-debouncer.ts` | housekeeping/watcher |
| `server/file-watcher.ts` | housekeeping/watcher |
| `server/lib/agent-tool-children.ts` | processes/agent_tool_children |
| `server/lib/archived-scope.ts` | product/text |
| `server/lib/background-shell-output.ts` | processes/probes |
| `server/lib/backup-prune.ts` | housekeeping/backups |
| `server/lib/backup-retention.ts` | housekeeping/backups |
| `server/lib/beat.ts` | processes/bridge |
| `server/lib/bounded-capture.ts` | processes/probes |
| `server/lib/bridge-create-ack.ts` | processes/bridge |
| `server/lib/bridge-watchdog.ts` | processes/bridge |
| `server/lib/brief-sections.ts` | product/text |
| `server/lib/browser-bridge-warn.ts` | product/text |
| `server/lib/bundle-probe.ts` | housekeeping/bundle |
| `server/lib/canonical-pane-state.ts` | product/panes |
| `server/lib/child-weight.ts` | processes/live_work |
| `server/lib/client-bundle.ts` | housekeeping/bundle |
| `server/lib/close-claim.ts` | processes/command_work |
| `server/lib/command-background.ts` | processes/command_work |
| `server/lib/command-redirect.ts` | processes/command_redirect |
| `server/lib/command-runs.ts` | processes/command_runs |
| `server/lib/command-services.ts` | processes/command_services |
| `server/lib/db-incremental-vacuum.ts` | housekeeping/database |
| `server/lib/db-slow-log.ts` | housekeeping/database |
| `server/lib/decide-yourself.ts` | integrations/decide_yourself |
| `server/lib/dev-bundle-reload.ts` | housekeeping/bundle |
| `server/lib/file-mtimes.ts` | housekeeping/file_tree |
| `server/lib/file-tree-cache.ts` | housekeeping/file_tree |
| `server/lib/ghost-script.ts` | processes/command_work |
| `server/lib/heap-census.ts` | housekeeping/loop_health |
| `server/lib/hook-auth.ts` | security/small |
| `server/lib/http-log.ts` | product/text |
| `server/lib/hub-live.ts` | product/hub_live |
| `server/lib/json-body.ts` | security/small |
| `server/lib/licenza.ts` | security/license |
| `server/lib/lifecycle-losses.ts` | processes/lifecycle_losses |
| `server/lib/live-terminals.ts` | processes/live_terminals |
| `server/lib/live-work.ts` | processes/live_work |
| `server/lib/load-top.ts` | processes/system_load |
| `server/lib/log-cursor.ts` | housekeeping/log_buffer |
| `server/lib/log-retention.ts` | housekeeping/retention |
| `server/lib/loop-lag-profile.ts` | housekeeping/loop_health |
| `server/lib/loop-lag-sampler.ts` | housekeeping/loop_health |
| `server/lib/loop-watchdog.ts` | housekeeping/loop_health |
| `server/lib/media-cleanup.ts` | housekeeping/media_cleanup |
| `server/lib/media-retention.ts` | housekeeping/retention |
| `server/lib/muted-projects.ts` | product/text |
| `server/lib/offload-guard.ts` | processes/offload_guard |
| `server/lib/outbound-cli.ts` | security/outbound_cli |
| `server/lib/outbound-config.ts` | security/outbound_config |
| `server/lib/outbound-staging.ts` | security/outbound_staging |
| `server/lib/outbound-summary.ts` | security/outbound_summary |
| `server/lib/owed-answers.ts` | integrations/owed_answers |
| `server/lib/own-ignored-file.ts` | housekeeping/own_ignored |
| `server/lib/pane-nav-outcome.ts` | product/browser |
| `server/lib/parked-asks.ts` | integrations/parked_asks |
| `server/lib/person-identities.ts` | security/identities |
| `server/lib/person-key-code.ts` | security/person_key |
| `server/lib/person-key-store.ts` | security/person_key |
| `server/lib/person-passkey.ts` | security/passkey |
| `server/lib/pinned-bun-path.ts` | processes/probes |
| `server/lib/png-pixels.ts` | product/png |
| `server/lib/project-visibility.ts` | security/access |
| `server/lib/provider-hold-broadcast.ts` | integrations/provider_hold |
| `server/lib/pty-bridge-selection.ts` | processes/bridge |
| `server/lib/real-path.ts` | security/small |
| `server/lib/release-deploy.ts` | integrations/release_deploy |
| `server/lib/reload-deferred.ts` | housekeeping/state |
| `server/lib/remote-check.ts` | integrations/remote_check |
| `server/lib/replica-health.ts` | housekeeping/replica |
| `server/lib/route-fault.ts` | product/text |
| `server/lib/run-leftovers.ts` | processes/run_leftovers |
| `server/lib/saving-phase.ts` | housekeeping/saving |
| `server/lib/secret-store.ts` | security/secrets |
| `server/lib/socket-principals.ts` | security/access |
| `server/lib/stale-cache.ts` | housekeeping/state |
| `server/lib/state-file.ts` | housekeeping/state |
| `server/lib/strip-ctrl.ts` | security/small |
| `server/lib/subagent-remote-decision.ts` | processes/subagent_remote |
| `server/lib/subagent-remote-run.ts` | processes/subagent_remote |
| `server/lib/system-bins.ts` | processes/probes |
| `server/lib/tab-close-policy.ts` | product/text |
| `server/lib/tab-resolver-deps.ts` | product/browser |
| `server/lib/trash.ts` | housekeeping/trash |
| `server/lib/tree-network-peers.ts` | processes/probes |
| `server/lib/websocket-options.ts` | product/text |
| `server/lib/xpc-attribution.ts` | processes/probes |
| `server/reasoning-translation/apple-adapter.ts` | integrations/reasoning_translation |
| `server/reasoning-translation/apple-helper-source.ts` | integrations/reasoning_translation |
| `server/reasoning-translation/service.ts` | integrations/reasoning_translation |
| `server/reasoning-translation/translator.ts` | integrations/reasoning_translation |
| `server/route-table.ts` | product/routes |
| `server/routes/browser-auto-open.ts` | product/browser |
| `server/routes/browser-bridge-focus.ts` | product/browser |
| `server/routes/browser-login-request.ts` | product/browser |
| `server/routes/browser-open-pane-flow.ts` | product/browser |
| `server/routes/goals.ts` | integrations/goals_routes |
| `server/routes/plan.ts` | product/plan, product/plan_store |
| `server/routes/public-profile.ts` | security/public_profile |
| `server/services/backlog-triage.ts` | integrations/backlog_triage |
| `server/services/change-undone.ts` | integrations/change_undone |
| `server/services/connections-registry.ts` | security/connections |
| `server/services/delegated-revocation-retry.ts` | security/revocation |
| `server/services/discord-activity.ts` | integrations/discord_activity |
| `server/services/discord-ipc.ts` | integrations/discord_ipc |
| `server/services/discord-presence.ts` | integrations/discord_presence |
| `server/services/goal-loop.ts` | integrations/goal_loop |
| `server/services/integration-measure.ts` | integrations/integration_measure |
| `server/services/keep-awake.ts` | housekeeping/keep_awake |
| `server/services/known-project-dirs.ts` | product/projects |
| `server/services/mac-bridge-relay.ts` | integrations/mac_bridge_relay |
| `server/services/media-cleanup-service.ts` | housekeeping/media_cleanup |
| `server/services/migrations-manifest-order.ts` | housekeeping/manifest_order |
| `server/services/model-follow-wiring.ts` | integrations/model_follow |
| `server/services/model-follow.ts` | integrations/model_follow |
| `server/services/model-proxy.ts` | security/model_proxy |
| `server/services/pane-retirement-cascade.ts` | product/panes |
| `server/services/plan.ts` | product/plan, product/plan_store |
| `server/services/production-release.ts` | integrations/production_release |
| `server/services/project-display-name.ts` | product/projects |
| `server/services/project-family-backfill.ts` | product/projects |
| `server/services/project-pause-alerts.ts` | integrations/project_pause |
| `server/services/project-pause-announce.ts` | integrations/project_pause |
| `server/services/project-pause-fallback.ts` | integrations/project_pause |
| `server/services/realign-collisions.ts` | integrations/realign_collisions |
| `server/services/retry-ceiling-store.ts` | integrations/retry_ceiling |
| `server/services/revisione-pr.ts` | integrations/revisione_pr |
| `server/services/swap-freeze.ts` | processes/swap_freeze |
| `server/services/temp-hygiene-service.ts` | housekeeping/temp_hygiene |
| `server/services/ui-state-backup.ts` | housekeeping/ui_state |
| `server/services/ui-state-canonical-repair.ts` | housekeeping/ui_state |
| `server/views/view-html.ts` | product/view_html |
| `server/webrtc-bridge.ts` | integrations/webrtc_bridge |
