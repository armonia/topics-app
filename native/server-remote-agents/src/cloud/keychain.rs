//! Is the cloud reachable from this machine? Claude Code's own login, the same
//! `claude --cloud` uses. The macOS Keychain is asked through the `security`
//! tool, and only after the framework said it is not locked.

use std::time::Duration;

use serde::Serialize;

use super::commands::Command;
use super::creds::Logins;

/// Deadline of the heartbeat's Keychain question.
pub const CLOUD_PROBE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct CloudProbe {
    pub present: bool,
    /// Any Keychain answer that is neither found nor "item not found" (44).
    pub locked: bool,
    /// The command did not answer in time: this reading is left out.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub skipped: bool,
}

/// The heartbeat's read of the cloud credentials: never a wait past `timeout`.
pub async fn cloud_credentials_probe(logins: &Logins, unlocked: &(dyn Fn() -> Option<bool> + Send + Sync), timeout: Duration) -> CloudProbe {
    let env = logins.env();
    if env.var("TOPICS_CLAUDE_CLOUD").as_deref() == Some("0") {
        return CloudProbe::default();
    }
    let dirs = env.cloud_config_dirs();
    if !dirs.is_empty() {
        return CloudProbe { present: logins.pick_dir_login(&dirs).await.is_some(), ..Default::default() };
    }
    if !env.macos || env.keychain_off() {
        return CloudProbe::default();
    }
    // A locked Keychain is seen without `security`, which would open the password dialog.
    if unlocked() == Some(false) {
        return CloudProbe::default();
    }
    let r = logins.commands().run(Command::new(&["security", "find-generic-password", "-s", "Claude Code-credentials"], timeout)).await;
    if r.timed_out {
        return CloudProbe { skipped: true, ..Default::default() };
    }
    CloudProbe { present: r.code == Some(0), locked: !matches!(r.code, Some(0 | 44)), skipped: false }
}

/// The boot's read: a command that does not answer in time reads as locked.
pub async fn cloud_credentials_boot_probe(logins: &Logins, unlocked: &(dyn Fn() -> Option<bool> + Send + Sync)) -> CloudProbe {
    let r = cloud_credentials_probe(logins, unlocked, CLOUD_PROBE_TIMEOUT).await;
    if r.skipped { CloudProbe { locked: true, ..Default::default() } } else { r }
}

/// Is the default Keychain unlocked? Asked to the Security framework, which
/// answers without any dialog. `None` = could not tell, or not macOS.
#[cfg(not(target_os = "macos"))]
pub fn default_keychain_unlocked() -> Option<bool> {
    None
}

#[cfg(target_os = "macos")]
pub use macos::default_keychain_unlocked;

#[cfg(target_os = "macos")]
#[path = "keychain_macos.rs"]
mod macos;
