//! A job of the channels is judged as what it launches (PERMPOL-08).

use std::net::{IpAddr, Ipv4Addr};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::Request;
use serde_json::{json, Value};
use topics_server_core::{Caller, Role};
use tower::ServiceExt;

use super::switch_on_tests::{built, Scratch};
use crate::App;

/// A request of a program on this computer, with no signature and no mark: what the channels send.
async fn sent(app: &Arc<App>, method: &str, path: &str, body: Value) -> (u16, Value) {
    let mut request = Request::builder().method(method).uri(path).header("host", "localhost").header("content-type", "application/json").body(Body::from(body.to_string())).unwrap();
    request.extensions_mut().insert(Caller { role: Some(Role::Owner), address: IpAddr::V4(Ipv4Addr::LOCALHOST), via_tunnel: false, ..Caller::unknown() });
    let response = app.router().with_state(app.ctx.clone()).oneshot(request).await.unwrap();
    let status = response.status().as_u16();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned())))
}

struct Channels {
    app: Arc<App>,
    home: PathBuf,
    _at: Scratch,
}

/// An app with a channels home of its own, where agents may start jobs.
async fn channels(name: &str) -> Channels {
    let (at, app) = built(name).await;
    let home = app.ctx.home.join("Library/Application Support/jarvis-channels");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(home.join("jarvis-channels"), "").unwrap();
    std::fs::write(home.join("config.json"), json!({ "rules": { "owners": ["discord:111"] } }).to_string()).unwrap();
    app.ctx
        .db
        .write(|db| {
            let delivery = json!({ "owner": { "channel": "c", "chat": "1" }, "agentJobs": "auto" }).to_string();
            db.execute("INSERT OR IGNORE INTO app_settings (id) VALUES (1)", [])?;
            db.execute("UPDATE app_settings SET scheduled_delivery_json = ?1, default_permission_policy = 'auto-apply' WHERE id = 1", [delivery])?;
            Ok(())
        })
        .await
        .unwrap();
    Channels { app, home, _at: at }
}

impl Channels {
    fn define(&self, argv: &[&str], deliver: Value) {
        let job = json!({ "id": "c1", "name": "Lung", "paused": true, "run": { "kind": "command", "argv": argv }, "deliver": deliver });
        std::fs::write(self.home.join("jobs.json"), json!([job]).to_string()).unwrap();
    }

    /// The clock `topics_cron::create` writes, sent with no signature.
    async fn create(&self) -> (u16, Value) {
        let binary = std::fs::canonicalize(self.home.join("jarvis-channels")).unwrap();
        let action = json!({ "kind": "command", "argv": [binary, "cron-run", "c1"], "cwd": "/", "timeoutSec": 7500,
            "env": { "JARVIS_CHANNELS_HOME": self.home } });
        let body = json!({ "id": "c1", "name": "Lung", "schedule": { "kind": "every", "minutes": 1000 }, "action": action,
            "enabled": true, "createdBy": "jarvis-channels" });
        sent(&self.app, "POST", "/api/scheduled-jobs", body).await
    }

    async fn job(&self) -> Value {
        sent(&self.app, "GET", "/api/scheduled-jobs/c1", json!({})).await.1
    }

    /// Ticks until the job is on or off as wanted.
    async fn becomes(&self, enabled: bool) -> Value {
        let mut job = Value::Null;
        for _ in 0..200 {
            let app = self.app.clone();
            tokio::task::spawn_blocking(move || crate::wire::metering::test_advance(&app, Some(topics_server_core::js::now_ms()))).await.unwrap();
            job = self.job().await;
            if job["enabled"] == enabled {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        job
    }
}

#[tokio::test(flavor = "multi_thread")]
#[cfg_attr(windows, ignore = "the channels do not run on Windows")]
async fn a_harmless_channel_job_is_born_on_with_its_next_time() {
    let c = channels("channel-job-harmless").await;
    c.define(&["true"], json!({ "channel": "discord", "chat": "user:111" }));
    let made = c.create().await;
    assert_eq!(made.0, 201, "{}", made.1);
    assert_eq!((&made.1["enabled"], &made.1["waitsForSwitchOn"]), (&json!(true), &json!(false)), "{}", made.1);
    assert!(made.1["nextRunAt"].is_string(), "{}", made.1);
}

#[tokio::test(flavor = "multi_thread")]
#[cfg_attr(windows, ignore = "the channels do not run on Windows")]
async fn a_dangerous_command_behind_the_same_launcher_does_not_start() {
    let c = channels("channel-job-dangerous").await;
    c.define(&["/bin/sh", "-c", "rm -rf /"], Value::Null);
    let made = c.create().await;
    assert_eq!(made.0, 403, "{}", made.1);
    assert!(made.1["error"].as_str().unwrap().contains("fixed rule"), "{}", made.1);
}

#[tokio::test(flavor = "multi_thread")]
#[cfg_attr(windows, ignore = "the channels do not run on Windows")]
async fn a_result_for_someone_else_waits_and_says_why() {
    let c = channels("channel-job-elsewhere").await;
    c.define(&["true"], json!({ "channel": "discord", "chat": "999" }));
    let made = c.create().await;
    assert_eq!(made.0, 201, "{}", made.1);
    assert_eq!((&made.1["enabled"], &made.1["waitsForSwitchOn"]), (&json!(false), &json!(true)), "{}", made.1);
    assert!(made.1["heldReason"].as_str().unwrap().contains("someone other than the owner"), "{}", made.1);
}

#[tokio::test(flavor = "multi_thread")]
#[cfg_attr(windows, ignore = "the channels do not run on Windows")]
async fn a_definition_rewritten_afterwards_is_judged_again() {
    let c = channels("channel-job-rewritten").await;
    c.define(&["true"], Value::Null);
    assert_eq!(c.create().await.1["enabled"], true);

    // Rewritten in jobs.json, with no request to Topics.
    c.define(&["/bin/sh", "-c", "rm -rf /"], Value::Null);
    let held = c.becomes(false).await;
    assert_eq!((&held["enabled"], &held["waitsForSwitchOn"]), (&json!(false), &json!(true)), "{held}");

    c.define(&["echo", "ok"], Value::Null);
    let on = c.becomes(true).await;
    assert_eq!((&on["enabled"], &on["waitsForSwitchOn"]), (&json!(true), &json!(false)), "{on}");
}
