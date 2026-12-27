//! `server/services/production-release.ts`: from a commit on main to a
//! production server that runs it.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use topics_server_core::js;

use super::jsx;
use super::ports::{GitOut, ReleaseHost};

pub const RELEASE_WINDOW_CAP_MS: i64 = 45 * 60_000;
pub const RELEASE_WINDOW_POLL_MS: i64 = 10_000;

#[derive(Debug, Clone, Copy, Deserialize)]
pub struct WindowReading {
    pub working: bool,
    pub unrecoverable: i64,
    pub lossless: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct PendingRelease {
    pub commit: String,
    pub staging: Option<String>,
    pub checkout: String,
}

pub struct ReleaseInput<'a> {
    pub checkout: Option<&'a str>,
    pub commit: &'a str,
}

#[derive(Debug, Clone)]
pub struct ReleaseOptions {
    pub boot_commit: Option<String>,
    pub work_dir: PathBuf,
    pub window_cap_ms: Option<i64>,
    pub poll_ms: Option<i64>,
}

fn marker(work: &Path) -> PathBuf {
    work.join("pending-release.json")
}

pub fn read_pending_release(work: &Path) -> Option<PendingRelease> {
    let raw: Value = serde_json::from_str(&std::fs::read_to_string(marker(work)).ok()?).ok()?;
    Some(PendingRelease {
        commit: raw["commit"].as_str()?.to_string(),
        checkout: raw["checkout"].as_str()?.to_string(),
        staging: raw["staging"].as_str().map(str::to_string),
    })
}

fn write_pending(work: &Path, p: &PendingRelease) -> std::io::Result<()> {
    std::fs::create_dir_all(work)?;
    std::fs::write(marker(work), js::stringify(&json!({ "commit": p.commit, "staging": p.staging, "checkout": p.checkout })))
}

fn clear_pending(work: &Path) {
    let _ = std::fs::remove_file(marker(work));
}

fn client_changed(files: &[String]) -> bool {
    files.iter().any(|f| f.starts_with("client/") || f.starts_with("shared/") || f == "package.json" || f == "bun.lock")
}

pub fn window_is_open(r: WindowReading) -> bool {
    if r.lossless {
        r.unrecoverable == 0
    } else {
        !r.working
    }
}

fn output(r: &GitOut) -> &str {
    jsx::trim(if r.stderr.is_empty() { &r.stdout } else { &r.stderr })
}

fn build_clean(host: &dyn ReleaseHost, work: &Path, checkout: &str, commit: &str, staging: &Path) -> Result<Option<String>, String> {
    let tree = work.join(format!("release-tree-{}", jsx::head16(commit, 12)));
    let tree_text = tree.to_string_lossy().into_owned();
    let _ = std::fs::remove_dir_all(&tree);
    let _ = std::fs::remove_dir_all(staging);
    if let Some(parent) = staging.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let add = host.run(&["git", "worktree", "add", "--detach", &tree_text, commit], checkout, Some(120_000))?;
    if add.code != 0 {
        return Ok(Some(format!("worktree add failed: {}", jsx::head16(output(&add), 200))));
    }
    let built = (|| {
        host.link_modules(checkout, &tree_text)?;
        let out = staging.to_string_lossy();
        let build = host.run(&["bun", "run", "scripts/build-client.ts", "--out", &out], &tree_text, Some(15 * 60_000))?;
        if build.code != 0 {
            return Ok(Some(format!("client build failed (exit {}): {}", build.code, jsx::tail16(output(&build), 300))));
        }
        Ok((!staging.join("index.html").exists()).then(|| "client build left no index.html".to_string()))
    })();
    host.run(&["git", "worktree", "remove", "--force", &tree_text], checkout, Some(60_000))?;
    let _ = std::fs::remove_dir_all(&tree);
    built
}

pub fn release_to_production(host: &dyn ReleaseHost, input: &ReleaseInput, options: &ReleaseOptions) -> Result<Value, String> {
    let Some(checkout) = input.checkout.map(jsx::trim).filter(|c| !c.is_empty()) else { return Ok(json!({ "status": "disabled" })) };
    let commit = input.commit;
    let short = jsx::head16(commit, 8);
    let work = options.work_dir.as_path();
    if host.run(&["git", "rev-parse", "HEAD"], checkout, None)?.code != 0 {
        return Ok(json!({ "status": "checkout-refused", "reason": "the production checkout is not a git checkout" }));
    }
    if host.run(&["git", "merge-base", "--is-ancestor", commit, "HEAD"], checkout, None)?.code != 0 {
        let ff = host.run(&["git", "merge", "--ff-only", commit], checkout, Some(120_000))?;
        if ff.code != 0 {
            let reason = format!("the checkout cannot fast-forward to {short}: {}", jsx::head16(output(&ff), 200));
            return Ok(json!({ "status": "checkout-refused", "reason": reason }));
        }
    }
    let mut files = None;
    if let Some(boot) = options.boot_commit.as_deref().filter(|b| !b.is_empty()) {
        let diff = host.run(&["git", "diff", "--name-only", &format!("{boot}..{commit}")], checkout, None)?;
        if diff.code == 0 {
            files = Some(diff.stdout.split('\n').map(jsx::trim).filter(|l| !l.is_empty()).map(str::to_string).collect::<Vec<_>>());
        }
    }
    let server = host.touches_server(files.as_deref());
    let client = files.as_deref().is_none_or(client_changed);
    if !server && !client {
        return Ok(json!({ "status": "nothing-to-release" }));
    }
    let mut staging = None;
    if client {
        let dir = work.join(format!("release-staging-{}", jsx::head16(commit, 12)));
        if let Some(why) = build_clean(host, work, checkout, commit, &dir)? {
            clear_pending(work);
            return Ok(json!({ "status": "build-failed", "reason": why }));
        }
        staging = Some(dir);
    }
    let public = Path::new(checkout).join("public").to_string_lossy().into_owned();
    if !server {
        // Only the client changed, so there is a staging folder.
        let Some(staging) = staging else { return Ok(json!({ "status": "nothing-to-release" })) };
        let broken = host.publish(&staging.to_string_lossy(), &public);
        let _ = std::fs::remove_dir_all(&staging);
        return Ok(match broken {
            Some(broken) => json!({ "status": "build-failed", "reason": format!("the published bundle is incomplete: {broken}") }),
            None => {
                host.log(&format!("[release] client published for {short}, no restart needed"));
                json!({ "status": "published-client" })
            }
        });
    }
    let staging_text = staging.as_ref().map(|s| s.to_string_lossy().into_owned());
    write_pending(work, &PendingRelease { commit: commit.into(), staging: staging_text, checkout: checkout.into() }).map_err(|e| e.to_string())?;
    let started = host.now_ms();
    let cap = options.window_cap_ms.unwrap_or(RELEASE_WINDOW_CAP_MS);
    let poll = options.poll_ms.unwrap_or(RELEASE_WINDOW_POLL_MS);
    while !window_is_open(host.reading()?) {
        if host.now_ms() - started >= cap {
            clear_pending(work);
            if let Some(staging) = &staging {
                let _ = std::fs::remove_dir_all(staging);
            }
            let minutes = (cap as f64 / 60_000.0 + 0.5).floor();
            host.log(&format!("[release] {short}: no window without turns in {} min, restart left to the next land", js::number(minutes)));
            return Ok(json!({ "status": "window-cap", "waitedMs": host.now_ms() - started }));
        }
        host.sleep_ms(poll);
    }
    host.log(&format!("[release] {short}: window open, restarting"));
    host.request_restart();
    Ok(json!({ "status": "restart-requested", "waitedMs": host.now_ms() - started }))
}

/// Run at boot: the new server publishes the bundle built for it.
pub fn finish_pending_release(work: &Path, boot_commit: Option<&str>, log: &dyn Fn(&str), publish: &dyn Fn(&str, &str) -> Option<String>) -> Value {
    let Some(pending) = read_pending_release(work) else { return json!({ "status": "none" }) };
    let cleanup = || {
        clear_pending(work);
        if let Some(staging) = pending.staging.as_deref().filter(|s| !s.is_empty()) {
            let _ = std::fs::remove_dir_all(staging);
        }
    };
    let short = jsx::head16(&pending.commit, 8);
    if boot_commit.filter(|b| !b.is_empty()) != Some(pending.commit.as_str()) {
        cleanup();
        return json!({ "status": "stale", "marked": pending.commit });
    }
    let mut published = false;
    if let Some(staging) = pending.staging.as_deref().filter(|s| !s.is_empty() && Path::new(s).join("index.html").exists()) {
        let public = Path::new(&pending.checkout).join("public").to_string_lossy().into_owned();
        if let Some(broken) = publish(staging, &public) {
            cleanup();
            log(&format!("[release] {short}: server is on the new commit but the bundle is incomplete: {broken}"));
            return json!({ "status": "broken", "reason": broken });
        }
        published = true;
    }
    cleanup();
    log(&format!("[release] {short}: server booted on the landed commit{}", if published { ", client published" } else { "" }));
    json!({ "status": "verified", "commit": pending.commit, "published": published })
}
