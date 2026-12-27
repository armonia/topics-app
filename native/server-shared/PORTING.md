# server-shared: what was translated

The 162 files of the `shared` entry of `openspec/changes/server-on-rust/ownership.json`.
No file is dead code. 27181 lines of TypeScript, 22811 lines of Rust in the modules
(ports, parity drivers and tests not counted). Exports only tests use (reset hooks) are not ported.

The parity proof is `cargo build && bun test ./parity`. Nothing here is wired into the server.
What waits for another card is declared in `src/ports/`.

| TypeScript | module | TS lines | Rust lines | state |
|---|---|---|---|---|
| `server/lib/abort-cause.ts` | `server::abort_cause` | 98 | 67 | ported: the WeakSet mark on a request is a boolean `internal` |
| `server/lib/agent-auth.ts` | `server::agent_auth` | 43 | 27 | ported |
| `server/lib/agent-profiles.ts` | `server::agent_profiles` | 120 | 193 | ported |
| `server/lib/agent-workspace.ts` | `server::agent_workspace` | 66 | 43 | ported |
| `server/lib/ask-user-bridge.ts` | `server::ask_user_bridge` | 543 | 359 | ported |
| `server/lib/atomic-write.ts` | `server::atomic_write` | 41 | 45 | ported |
| `server/lib/autonomy-mode.ts` | `server::autonomy_mode` | 159 | 32 | ported |
| `server/lib/background-notice.ts` | `server::background_notice` | 210 | 300 | ported |
| `server/lib/boot-timer-delay.ts` | `server::boot_timer_delay` | 13 | 21 | ported |
| `server/lib/cancelled-notice.ts` | `server::cancelled_notice` | 465 | 213 | ported |
| `server/lib/canonical-project-path.ts` | `server::canonical_project_path` | 36 | 31 | ported |
| `server/lib/child-env.ts` | `server::child_env` | 15 | 10 | ported |
| `server/lib/claude-bin.ts` | `server::claude_bin` | 44 | 28 | ported |
| `server/lib/client-project-path.ts` | `server::client_project_path` | 44 | 14 | ported |
| `server/lib/data-dir.ts` | `server::data_dir` | 235 | 162 | ported |
| `server/lib/delegated-agent-start.ts` | `server::delegated_agent_start` | 397 | 509 | ported |
| `server/lib/device-time-zone.ts` | `server::device_time_zone` | 158 | 213 | ported |
| `server/lib/escape-html.ts` | `server::escape_html` | 14 | 16 | ported |
| `server/lib/file-tail.ts` | `server::file_tail` | 142 | 137 | ported |
| `server/lib/front-channel.ts` | `server::front_channel` | 156 | 156 | ported |
| `server/lib/human-hold-events.ts` | `server::human_hold_events` | 100 | 83 | ported |
| `server/lib/human-hold.ts` | `server::human_hold` | 88 | 25 | ported |
| `server/lib/instance-files.ts` | `server::instance_files` | 140 | 126 | ported |
| `server/lib/low-priority.ts` | `server::low_priority` | 225 | 179 | ported |
| `server/lib/native-parity.ts` | `server::native_parity` | 452 | 420 | ported |
| `server/lib/orgs.ts` | `server::orgs` | 193 | 95 | ported |
| `server/lib/outbound-gate.ts` | `server::outbound_gate` | 641 | 441 | ported |
| `server/lib/path-containment.ts` | `server::path_containment` | 49 | 168 | ported |
| `server/lib/person-signature.ts` | `server::person_signature` | 238 | 329 | ported |
| `server/lib/principals.ts` | `server::principals` | 117 | 85 | ported |
| `server/lib/project-identity.ts` | `server::project_identity` | 81 | 94 | ported |
| `server/lib/project-scripts.ts` | `server::project_scripts` | 487 | 539 | ported |
| `server/lib/provider-hold.ts` | `server::provider_hold` | 499 | 483 | ported |
| `server/lib/quiet-mode.ts` | `server::quiet_mode` | 76 | 45 | ported |
| `server/lib/request-signer.ts` | `server::request_signer` | 58 | 57 | ported |
| `server/lib/resend-count.ts` | `server::resend_count` | 150 | 133 | ported |
| `server/lib/secret-redaction.ts` | `server::secret_redaction` | 93 | 96 | ported |
| `server/lib/slash-command-source.ts` | `server::slash_command_source` | 364 | 317 | ported |
| `server/lib/sqlite-busy.ts` | `server::sqlite_busy` | 84 | 86 | ported |
| `server/lib/subagent-result.ts` | `server::subagent_result` | 449 | 484 | ported |
| `server/lib/subagent-store.ts` | `server::subagent_store` | 481 | 477 | ported |
| `server/lib/subagent-tool-policy.ts` | `server::subagent_tool_policy` | 136 | 119 | ported |
| `server/lib/swap-freeze-hold.ts` | `server::swap_freeze_hold` | 73 | 86 | ported |
| `server/lib/tab-resolver.ts` | `server::tab_resolver` | 1041 | 641 | ported |
| `server/lib/unref-sleep.ts` | `server::unref_sleep` | 3 | 8 | ported |
| `server/lib/wake-adoption.ts` | `server::wake_adoption` | 206 | 163 | ported |
| `server/lib/warn-throttled.ts` | `server::warn_throttled` | 38 | 37 | ported |
| `server/routes/terminal-shared.ts` | `routes::terminal_shared` | 90 | 81 | ported |
| `server/services/agent-census.ts` | `services::agent_census` | 372 | 249 | ported |
| `server/services/app-settings.ts` | `services::app_settings` | 794 | 580 | ported |
| `server/services/channels-db-path.ts` | `services::channels_db_path` | 12 | 13 | ported |
| `server/services/daemon-state.ts` | `services::daemon_state` | 486 | 461 | ported |
| `server/services/image-shape.ts` | `services::image_shape` | 242 | 172 | ported |
| `server/services/lifecycle-hooks.ts` | `services::lifecycle_hooks` | 442 | 356 | ported |
| `server/services/profile-stats.ts` | `services::profile_stats` | 364 | 282 | ported |
| `server/services/project-path-resolver.ts` | `services::project_path_resolver` | 513 | 446 | ported |
| `server/services/project-pause.ts` | `services::project_pause` | 216 | 284 | ported |
| `server/services/project-store.ts` | `services::project_store` | 287 | 335 | ported |
| `server/services/red-bounce.ts` | `services::red_bounce` | 242 | 223 | ported |
| `server/services/retirement.ts` | `services::retirement` | 343 | 285 | ported |
| `server/services/rework-notes.ts` | `services::rework_notes` | 24 | 8 | ported |
| `server/types.ts` | `server::server_types` | 770 | 178 | partial: `AppContext`, `RouteHandler` (Rust has `Ctx`), socket state, `ErrorResponseOptions` and the live fields of `ActiveStream` stay out |
| `server/utils/path-env.ts` | `utils::path_env` | 228 | 180 | ported |
| `shared/account.ts` | `shared::account` | 82 | 41 | ported |
| `shared/agent-action.ts` | `shared::agent_action` | 230 | 204 | ported |
| `shared/agent-home.ts` | `shared::agent_home` | 70 | 38 | ported |
| `shared/agent-identity.ts` | `shared::agent_identity` | 103 | 134 | ported |
| `shared/agent-owned.ts` | `shared::agent_owned` | 19 | 28 | ported |
| `shared/agent-start-capability.ts` | `shared::agent_start_capability` | 21 | 39 | ported |
| `shared/agent-tools.ts` | `shared::agent_tools` | 87 | 125 | ported |
| `shared/agent-wait-cap.ts` | `shared::agent_wait_cap` | 21 | 17 | ported |
| `shared/agents-health.ts` | `shared::agents_health` | 41 | 85 | ported |
| `shared/api-provider-credentials.ts` | `shared::api_provider_credentials` | 2 | 11 | ported |
| `shared/ask-class.ts` | `shared::ask_class` | 105 | 86 | ported |
| `shared/ask-images.ts` | `shared::ask_images` | 64 | 122 | ported |
| `shared/auth-codes.ts` | `shared::auth_codes` | 144 | 46 | ported |
| `shared/background-shell-registry.ts` | `shared::background_shell_registry` | 36 | 33 | ported |
| `shared/background-work.ts` | `shared::background_work` | 97 | 97 | ported |
| `shared/browser-site-record.ts` | `shared::browser_site_record` | 19 | 10 | ported |
| `shared/browser-ws-chunks.ts` | `shared::browser_ws_chunks` | 64 | 98 | ported |
| `shared/change-set.ts` | `shared::change_set` | 36 | 25 | ported |
| `shared/channel-origin.ts` | `shared::channel_origin` | 28 | 26 | ported |
| `shared/claude-model-id.ts` | `shared::claude_model_id` | 89 | 88 | ported |
| `shared/close-ready.ts` | `shared::close_ready` | 34 | 2 | left: only the client calls it |
| `shared/command-runs.ts` | `shared::command_runs` | 20 | 26 | ported |
| `shared/comment-author.ts` | `shared::comment_author` | 226 | 125 | ported |
| `shared/connections.ts` | `shared::connections` | 78 | 99 | ported |
| `shared/created-by.ts` | `shared::created_by` | 50 | 46 | ported |
| `shared/direct-endpoints.ts` | `shared::direct_endpoints` | 182 | 222 | ported |
| `shared/effort.ts` | `shared::effort` | 46 | 5 | ported |
| `shared/error-text.ts` | `shared::error_text` | 29 | 37 | ported |
| `shared/fallback-engines.ts` | `shared::fallback_engines` | 6 | 20 | ported |
| `shared/file-tree.ts` | `shared::file_tree` | 6 | 16 | ported |
| `shared/free-models.ts` | `shared::free_models` | 175 | 263 | ported |
| `shared/friendship.ts` | `shared::friendship` | 50 | 26 | ported |
| `shared/gate-slowdown.ts` | `shared::gate_slowdown` | 62 | 27 | ported |
| `shared/grouping-parent.ts` | `shared::grouping_parent` | 34 | 26 | ported |
| `shared/hub-live.ts` | `shared::hub_live` | 9 | 19 | ported |
| `shared/i18n-views-en.ts` | `shared::i18n_views_en` | 43 | 37 | ported |
| `shared/i18n-views-it.ts` | `shared::i18n_views_it` | 43 | 37 | ported |
| `shared/intake-plan.ts` | `shared::intake_plan` | 302 | 2 | left: only the client calls it |
| `shared/interaction-histogram.ts` | `shared::interaction_histogram` | 74 | 2 | left: only the client and `scripts/check-inp-shell.ts` |
| `shared/lean-tool-call.ts` | `shared::lean_tool_call` | 586 | 280 | ported |
| `shared/licenza-motivi.ts` | `shared::licenza_motivi` | 34 | 14 | ported |
| `shared/live-terminals.ts` | `shared::live_terminals` | 39 | 34 | ported |
| `shared/live-work.ts` | `shared::live_work` | 158 | 123 | ported |
| `shared/media-kind.ts` | `shared::media_kind` | 102 | 44 | ported |
| `shared/media-sizes.ts` | `shared::media_sizes` | 13 | 9 | ported |
| `shared/migration-numbers.ts` | `shared::migration_numbers` | 112 | 69 | partial: `legacyNumbered` is used by a CI script only |
| `shared/model-pricing.ts` | `shared::model_pricing` | 209 | 207 | ported |
| `shared/modelMaker.ts` | `shared::model_maker` | 103 | 107 | ported |
| `shared/modelMergeKey.ts` | `shared::model_merge_key` | 48 | 72 | ported |
| `shared/person-copy.ts` | `shared::person_copy` | 155 | 172 | ported |
| `shared/plan-decision.ts` | `shared::plan_decision` | 90 | 6 | partial: the three constants; the readers are client only |
| `shared/plan-file.ts` | `shared::plan_file` | 22 | 18 | ported |
| `shared/plan.ts` | `shared::plan` | 89 | 153 | ported |
| `shared/presence-phrase.ts` | `shared::presence_phrase` | 171 | 101 | ported |
| `shared/profile.ts` | `shared::profile` | 56 | 24 | ported |
| `shared/project-family.ts` | `shared::project_family` | 217 | 157 | partial: server part; `parentChoices`, `suggestParents`, `siblingScore` are client only |
| `shared/project-keys.ts` | `shared::project_keys` | 46 | 29 | partial: `projectLayoutKey` is client only |
| `shared/project-label.ts` | `shared::project_label` | 9 | 14 | ported |
| `shared/project-name.ts` | `shared::project_name` | 45 | 36 | ported |
| `shared/project-order.ts` | `shared::project_order` | 41 | 38 | ported |
| `shared/project-scripts.ts` | `shared::project_scripts` | 26 | 11 | ported |
| `shared/prompt-number.ts` | `shared::prompt_number` | 63 | 79 | ported |
| `shared/provider-hold.ts` | `shared::provider_hold` | 153 | 252 | ported |
| `shared/provider-labels.ts` | `shared::provider_labels` | 31 | 26 | ported |
| `shared/pty-bridge.ts` | `shared::pty_bridge` | 15 | 16 | ported |
| `shared/reasoning-sentences.ts` | `shared::reasoning_sentences` | 33 | 24 | ported |
| `shared/relay-crypto.ts` | `shared::relay_crypto` | 137 | 177 | ported |
| `shared/relay-fake.ts` | `shared::relay_fake` | 664 | 3 | left: in-memory relay only tests import |
| `shared/relay-http.ts` | `shared::relay_http` | 288 | 418 | ported |
| `shared/relay-identita.ts` | `shared::relay_identita` | 89 | 82 | ported |
| `shared/relay-ws.ts` | `shared::relay_ws` | 237 | 142 | ported |
| `shared/screen-work.ts` | `shared::screen_work` | 25 | 24 | ported |
| `shared/shell-act.ts` | `shared::shell_act` | 97 | 197 | ported |
| `shared/shell-programs.ts` | `shared::shell_programs` | 215 | 405 | ported |
| `shared/shell-reading.ts` | `shared::shell_reading` | 295 | 570 | ported |
| `shared/shell-split.ts` | `shared::shell_split` | 118 | 234 | ported |
| `shared/shortcuts.ts` | `shared::shortcuts` | 269 | 3 | left: only the client and `scripts/gen-shortcuts.ts` |
| `shared/slash-invocation.ts` | `shared::slash_invocation` | 44 | 2 | left: only the client |
| `shared/spec-duplicate-ids.ts` | `shared::spec_duplicate_ids` | 141 | 161 | ported |
| `shared/stopped-log.ts` | `shared::stopped_log` | 20 | 19 | ported |
| `shared/stt.ts` | `shared::stt` | 76 | 64 | ported |
| `shared/subagent-models.ts` | `shared::subagent_models` | 9 | 4 | ported |
| `shared/swap-freeze.ts` | `shared::swap_freeze` | 86 | 38 | ported |
| `shared/tab-link.ts` | `shared::tab_link` | 315 | 242 | partial: `buildTabLink` and other client-only exports stay out |
| `shared/test-time-slack.ts` | `shared::test_time_slack` | 91 | 91 | ported |
| `shared/tool-call-detail.ts` | `shared::tool_call_detail` | 323 | 171 | ported |
| `shared/tool-detail.ts` | `shared::tool_detail` | 647 | 484 | ported |
| `shared/tool-phrase.ts` | `shared::tool_phrase` | 130 | 26 | partial: types only; `toolPhrase` is client only |
| `shared/tool-result-text.ts` | `shared::tool_result_text` | 99 | 51 | ported |
| `shared/types.ts` | `shared::types` | 1856 | 2120 | ported |
| `shared/views-format.ts` | `shared::views_format` | 47 | 195 | ported |
| `shared/views-table.ts` | `shared::views_table` | 144 | 171 | ported |
| `shared/views-timeline.ts` | `shared::views_timeline` | 138 | 170 | ported |
| `shared/views-util.ts` | `shared::views_util` | 84 | 210 | ported |
| `shared/views.ts` | `shared::views` | 229 | 292 | ported |
| `shared/voice-intent.ts` | `shared::voice_intent` | 11 | 11 | ported |
| `shared/waiting-kind.ts` | `shared::waiting_kind` | 3 | 7 | ported |
| `shared/waits-on-person.ts` | `shared::waits_on_person` | 135 | 117 | ported |
| `shared/workflow.ts` | `shared::workflow` | 365 | 286 | partial: server part; `personPathsToText/FromText`, `columnOfTask`, `defaultColumnFor` are client only |
