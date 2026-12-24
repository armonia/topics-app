//! Area `integrations` of the slice.

pub mod ports;

pub mod decide_yourself;
pub mod discord_activity;
pub mod discord_ipc;
pub mod discord_presence;
pub mod goal_loop;
pub mod jsx;
pub mod provider_hold;
pub mod model_follow;
pub mod change_undone;
pub mod integration_measure;
pub mod production_release;
pub mod release_deploy;

/// `mkdtemp`: a new folder with a random suffix under `root`.
pub(crate) fn temp_dir_in(root: &std::path::Path, prefix: &str) -> std::io::Result<std::path::PathBuf> {
    use std::hash::{BuildHasher, Hasher};
    for _ in 0..100 {
        let random = std::collections::hash_map::RandomState::new().build_hasher().finish();
        let dir = root.join(format!("{prefix}{:06x}", random & 0xff_ffff));
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        match builder.create(&dir) {
            Ok(()) => return Ok(dir),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
    Err(std::io::ErrorKind::AlreadyExists.into())
}

pub(crate) fn temp_dir(prefix: &str) -> std::io::Result<std::path::PathBuf> {
    temp_dir_in(&std::env::temp_dir(), prefix)
}
pub mod owed_answers;
pub mod parked_asks;
pub mod project_pause;
pub mod realign_collisions;
pub mod remote_check;
pub mod retry_ceiling;
pub mod revisione_pr;
pub mod backlog_triage;
pub mod goals_routes;
pub mod mac_bridge_relay;
pub mod reasoning_translation;
pub mod webrtc_bridge;
