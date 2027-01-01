//! The public surface other crates build on.
//!
//! Naming rule, so a caller can predict a path before reading it: the file
//! `shared/foo-bar.ts` is [`crate::shared`]`::foo_bar`, `server/lib/x.ts` is
//! `server::x`, `server/services/x.ts` is `services::x`, `server/routes/x.ts`
//! is `routes::x`, `server/utils/x.ts` is `utils::x`, `server/types.ts` is
//! `server::server_types`. An exported `fooBar` is `foo_bar`; a type keeps its
//! name.
//!
//! Re-exported here: what most slices ask for first.

use std::collections::BTreeMap;

/// An environment, injected as Bun injects `process.env`.
pub type Env = BTreeMap<String, String>;

/// The environment of this process; entries that are not UTF-8 are skipped.
pub fn process_env() -> Env {
    std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect()
}

/// `env.X || …`: unset and empty are the same.
pub fn env_value<'a>(env: &'a Env, name: &str) -> Option<&'a str> {
    env.get(name).map(String::as_str).filter(|v| !v.is_empty())
}

// The data folders (`scripts/lib/state/data-dir.ts`).
pub use crate::server::data_dir::{
    app_data_roots, assert_not_live_state_under_test, env_data_dir, is_test_process, resolve_app_data_dir, resolve_data_dir,
    resolve_secrets_dir, resolve_state_dir, state_dir_target, topics_home, LIVE_DB_NAME, RETIRED_DB_NAME,
};
// Safe writes (`scripts/lib/state/atomic-write.ts`).
pub use crate::server::atomic_write::{atomic_temp_path, write_file_atomic};
// Project identity.
pub use crate::ports::BoardIds;
pub use crate::server::canonical_project_path::canonical_project_path;
pub use crate::server::project_identity::{
    canonical_project_identity, project_alias_placeholders, project_path_of_any_id, CanonicalProjectIdentity, ProjectIdentityResolver,
};
pub use crate::services::channels_db_path::channels_db_path;
// Settings (`server/services/app-settings.ts`); the `resolve_*` rules live in the module.
pub use crate::ports::SettingsRules;
pub use crate::services::app_settings::{get_app_settings, read_app_settings, update_app_settings, AppSettings};
// The types shared with the client (`shared/types.ts`) and the server's own (`server/types.ts`).
pub use crate::server::server_types;
pub use crate::shared::types;
