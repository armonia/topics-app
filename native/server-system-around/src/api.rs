//! Public types and functions of the crate.
//!
//! Signatures first: a body still `todo!()` belongs to a module not yet written.

use std::path::Path;

use serde::Serialize;
use serde_json::Value;

// ---- licence (server/lib/licenza.ts) ----

pub use crate::security::license::{
    allowed, load_keys, token_path as license_token_path, verify_token as verify_license_token, Entitlement, LicenseService, LicenseSwitch,
    Reason as LicenseReason, Request as LicenseRequest,
};

// ---- secrets (server/lib/secret-store.ts) ----

pub use crate::security::secrets::{create_secret_store, AgeOptions, Allowlist, SecretError, SecretMap, SecretStore};

// ---- what goes out (server/lib/outbound-*.ts) ----

pub use crate::security::outbound_cli::{resolve_cli_path, run_cli, CliRun};
pub use crate::security::outbound_config::{pick_account, read_google_client, read_google_config, read_mail_config, ConfigError, EnvMap, MailAccount, MailConfig};
pub use crate::security::outbound_staging::{verify_frozen, FrozenAttachments, Staging};
pub use crate::security::outbound_summary::{decode_raw_mail, gmail_sends_mail, google_write_summary};

// ---- who is who, and who may see what ----

pub use crate::security::access::{observer_from_device, sees_project, socket_may_read_topic, socket_may_receive_frame};
pub use crate::security::identities::{author_for_sender, merge_channel_person, parse_sender, sender_allowed};
pub use crate::security::person_key::{PersonKeyCode, PersonKeys};
pub use crate::security::small::{bearer_matches, is_loopback_host, read_json_object, real_path_for_new_entry, strip_ctrl, strip_ctrl_or_null};

// ---- integrations ----

pub use crate::integrations::decide_yourself::decide_yourself_question;
pub use crate::integrations::discord_activity::{build_activity, PresenceSnapshot};
pub use crate::integrations::discord_presence::{Presence, PresenceConfig, PresenceSettings, PresenceSource};
pub use crate::integrations::goals_routes::handle as handle_goals_route;
pub use crate::integrations::model_follow::{run_model_follow, FollowResult};

/// `input` is `{snapshot, level, lang, image}`; `Null` when there is nothing to publish.
pub fn discord_activity(input: &Value) -> Value {
    let Ok(snapshot) = serde_json::from_value::<PresenceSnapshot>(input["snapshot"].clone()) else { return Value::Null };
    let text = |k: &str, fallback: &'static str| input[k].as_str().unwrap_or(fallback).to_string();
    build_activity(&snapshot, &text("level", "activity"), &text("lang", "auto"), input["image"].as_str()).unwrap_or(Value::Null)
}

// ---- processes and terminals ----

pub use crate::processes::live_work::{live_work_rows, LiveWorkInput, LIVE_WORK_ENDED_TTL_MS};
pub use crate::processes::agent_tool_children::{guard_set, tool_roots, AgentSessionRef, NativeCommandRef, PsRow, ToolRoot};
pub use crate::processes::command_redirect::{stdout_target_of, StdoutTarget};
pub use crate::processes::command_runs::{latest_runs, CommandRun, CommandRuns};
pub use crate::processes::command_services::{ListenAddress, ServiceWatch};
pub use crate::processes::live_terminals::{LiveTerminal, LiveTerminals};
pub use crate::processes::swap_freeze::{SwapFreezeView, SwapFreezer};

// ---- housekeeping ----

pub use crate::housekeeping::trash::{move_to_trash, TrashResult};

// ---- plan, views, panes ----

pub use crate::product::hub_live::HubLive;
pub use crate::product::panes::{canonical_pane_snapshot, compute_cascade, project_pane_id, project_path_of_pane_id};
pub use crate::product::plan::{build_plan, PlanOptions};
pub use crate::product::plan_store::{handle as handle_plan_request, PlanRequest, PLAN_TABLES};
pub use crate::product::projects::{build_project_names, known_project_dirs, list_picker_projects, project_display_name};
pub use crate::product::view_html::{document_of, render_view_app_shell, render_view_fragment};
