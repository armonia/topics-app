//! `server/boot/production-release-wiring.ts`: after a land, the commit goes to
//! the production checkout named in the settings. The steps are
//! `production_release`'s; this is what they need of the server.
//! The end of a release that asked for a restart is `boot::finish_release`.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use topics_server_chat_around::api::SharedWait;
use topics_server_core::{dirs, js};
use topics_server_fleet::api::processes::SpawnOptions;
use topics_server_fleet::processes::spawn::run_bounded;
use topics_server_landing::api::touches_server;
use topics_server_system_around::integrations::ports::{GitOut, ReleaseHost};
use topics_server_system_around::integrations::production_release::{release_to_production, ReleaseInput, ReleaseOptions, WindowReading};

use super::quiet_skip;
use crate::wire::{landing, restart};
use crate::App;

/// A command with no cap of its own still ends.
const DEFAULT_CAP: Duration = Duration::from_secs(120);

/// What this server was started from, and whether a release is running.
pub(super) struct Releases {
    boot_commit: Option<String>,
    running: AtomicBool,
}

impl Releases {
    /// Read at boot: a release moves the checkout the server may run from.
    pub(super) fn read(root: &Path) -> Self {
        let head = std::process::Command::new("git").arg("-C").arg(root).args(["rev-parse", "HEAD"]).output().ok();
        let head = head.filter(|o| o.status.success()).map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());
        Self { boot_commit: head.filter(|h| !h.is_empty()), running: AtomicBool::new(false) }
    }
}

struct Host {
    app: Arc<App>,
    runtime: tokio::runtime::Handle,
}

impl ReleaseHost for Host {
    fn run(&self, argv: &[&str], cwd: &str, cap_ms: Option<u64>) -> Result<GitOut, String> {
        let argv: Vec<String> = argv.iter().map(|a| a.to_string()).collect();
        let options = SpawnOptions { cwd: Some(PathBuf::from(cwd)), timeout: cap_ms.map_or(DEFAULT_CAP, Duration::from_millis), ..Default::default() };
        let done = self.runtime.block_on(run_bounded(&argv, options));
        Ok(GitOut { code: done.exit_code.filter(|_| !done.timed_out).unwrap_or(-1), stdout: done.stdout, stderr: done.stderr })
    }

    fn touches_server(&self, files: Option<&[String]>) -> bool {
        touches_server(files)
    }

    /// Nothing is counted as coming back after a restart (`wire/restart.rs`).
    fn reading(&self) -> Result<WindowReading, String> {
        let live = landing::live(&self.app)?;
        let held = live.cards + live.lands + live.chats.len();
        Ok(WindowReading { working: held > 0, unrecoverable: held as i64, lossless: false })
    }

    /// The door of `restart-when-idle`, then the server's own stop.
    fn request_restart(&self) {
        let app = self.app.clone();
        self.runtime.spawn(async move {
            if restart::wait_until_idle(app, &SharedWait::default()).await.is_some() {
                #[cfg(unix)]
                // SAFETY: `raise` signals this process and touches no memory.
                unsafe {
                    libc::raise(libc::SIGTERM);
                }
                #[cfg(not(unix))]
                std::process::exit(0);
            }
        });
    }

    fn sleep_ms(&self, ms: i64) {
        std::thread::sleep(Duration::from_millis(ms.max(0) as u64));
    }

    fn now_ms(&self) -> i64 {
        js::now_ms()
    }

    fn log(&self, line: &str) {
        println!("{line}");
    }

    fn link_modules(&self, checkout: &str, worktree: &str) -> Result<(), String> {
        for under in ["node_modules", "client/node_modules"] {
            let (from, to) = (Path::new(checkout).join(under), Path::new(worktree).join(under));
            if !from.exists() || to.exists() {
                continue;
            }
            #[cfg(unix)]
            std::os::unix::fs::symlink(&from, &to).map_err(|e| e.to_string())?;
            #[cfg(windows)]
            std::os::windows::fs::symlink_dir(&from, &to).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    fn publish(&self, staging: &str, public_dir: &str) -> Option<String> {
        super::boot::publish(staging, public_dir)
    }
}

/// The release of `commit`, on the calling thread, which may wait for a long
/// time. `None` when none is asked: no checkout in the settings, or one running.
fn release(app: &Arc<App>, runtime: &tokio::runtime::Handle, work: PathBuf, repo: &str, commit: &str) -> Option<Result<serde_json::Value, String>> {
    let set = app.ctx.db.read_blocking(|db| db.query_row("SELECT production_checkout FROM app_settings WHERE id = 1", [], |r| r.get::<_, Option<String>>(0)));
    let checkout = set.ok().flatten().filter(|c| !c.trim().is_empty())?;
    let releases = app.services.find::<Releases>()?;
    if releases.running.swap(true, Ordering::SeqCst) {
        return None;
    }
    let host = Host { app: app.clone(), runtime: runtime.clone() };
    // The marker is compared with the booted commit, which is a full sha.
    let full = host.run(&["git", "rev-parse", &format!("{commit}^{{commit}}")], repo, None).ok();
    let full = full.filter(|o| o.code == 0).map(|o| o.stdout.trim().to_string()).filter(|s| !s.is_empty());
    let input = ReleaseInput { checkout: Some(&checkout), commit: full.as_deref().unwrap_or(commit) };
    let options = ReleaseOptions { boot_commit: releases.boot_commit.clone(), work_dir: work, window_cap_ms: None, poll_ms: None };
    let out = release_to_production(&host, &input, &options);
    releases.running.store(false, Ordering::SeqCst);
    Some(out)
}

/// The hook a confirmed land calls: fire and forget, the outcome is in the log.
pub(crate) fn release_after_land(app: &Arc<App>, runtime: &tokio::runtime::Handle, repo: &str, commit: &str) {
    if quiet_skip("production release") {
        return;
    }
    let (app, runtime, repo, commit) = (app.clone(), runtime.clone(), repo.to_string(), commit.to_string());
    std::thread::spawn(move || {
        let short: String = commit.chars().take(8).collect();
        match release(&app, &runtime, dirs::topics_home().join("release"), &repo, &commit) {
            Some(Ok(out)) => {
                let reason = out["reason"].as_str().map(|r| format!(" ({r})")).unwrap_or_default();
                println!("[release] {short}: {}{reason}", out["status"].as_str().unwrap_or("?"));
            }
            Some(Err(error)) => eprintln!("[release] {short}: failed: {error}"),
            None => {}
        }
    });
}

#[cfg(test)]
mod tests;
