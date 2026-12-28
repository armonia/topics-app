//! `server/lib/child-weight.ts`: what a sub-agent weighs on its live-work row.
//! A native child answers from its engine's usage and the context measured for
//! its chat; a CLI child from its transcript.
//!
//! The strip asks for every child more than once a second, so the transcripts
//! have a reader of their own that takes from disk only what was appended since
//! the last question and keeps the totals in memory.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use serde_json::Value;
use topics_server_core::Ctx;
use topics_server_db::session_context::get_session_context;
use topics_server_metering::api::{classify_context, window_for_measure, DeclaredWindows, TranscriptUsageReader};
use topics_server_metering::money::ports::ContextTable;
use topics_server_providers::registry::small::NATIVE_USAGE;
use topics_server_providers::registry::snapshot::SnapshotManager;
use topics_server_system_around::processes::live_work::{cli_child_weight, native_child_weight, WorkWeight};
use topics_server_system_around::processes::ports::{ContextSize, SessionUsage, UsagePort};

use crate::App;

/// Building the provider snapshot is not for every question of every child.
const DECLARED_FOR: Duration = Duration::from_secs(10);

#[derive(Default)]
pub(super) struct ChildWeights {
    transcripts: Mutex<TranscriptUsageReader>,
    declared: Mutex<Option<(Instant, Arc<DeclaredWindows>)>>,
}

impl ChildWeights {
    pub(super) fn native(&self, app: &App, ctx: &Ctx, child: &Value) -> Option<Value> {
        let port = Port { of: self, app, ctx };
        wire(native_child_weight(&port, child["sessionKey"].as_str(), child["model"].as_str()))
    }

    pub(super) fn cli(&self, app: &App, ctx: &Ctx, child: &Value) -> Option<Value> {
        let port = Port { of: self, app, ctx };
        wire(cli_child_weight(&port, child["cwd"].as_str().unwrap_or_default(), child["claudeSessionId"].as_str()))
    }

    /// The windows the providers declared.
    fn declared(&self, app: &App) -> Arc<DeclaredWindows> {
        let mut kept = self.declared.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some((_, windows)) = kept.as_ref().filter(|(at, _)| at.elapsed() < DECLARED_FOR) {
            return windows.clone();
        }
        let mut windows = DeclaredWindows::default();
        if let Some(snapshots) = app.services.find::<SnapshotManager>() {
            for entry in snapshots.snapshot()["providers"].as_array().into_iter().flatten() {
                windows.publish(entry["provider"].as_str().or(entry["name"].as_str()).unwrap_or_default(), entry["modelContextWindows"].as_object());
            }
        }
        let windows = Arc::new(windows);
        *kept = Some((Instant::now(), windows.clone()));
        windows
    }
}

fn wire(weight: Option<WorkWeight>) -> Option<Value> {
    weight.and_then(|w| serde_json::to_value(w).ok())
}

struct Port<'a> {
    of: &'a ChildWeights,
    app: &'a App,
    ctx: &'a Ctx,
}

impl Port<'_> {
    fn table(&self) -> Option<Arc<Box<dyn ContextTable>>> {
        self.app.services.find::<Box<dyn ContextTable>>()
    }
}

fn size(used: f64, size: f64, estimated: bool) -> ContextSize {
    ContextSize { used: used as i64, size: size as i64, estimated }
}

impl UsagePort for Port<'_> {
    fn read_native_usage(&self, session_key: &str) -> Option<SessionUsage> {
        let u = NATIVE_USAGE.read(session_key)?;
        Some(SessionUsage { billable_tokens: u.billable_tokens as i64, cache_read_tokens: u.cache_read_tokens as i64, cost_usd: u.cost_usd })
    }

    fn measured_context(&self, session_key: &str, model: Option<&str>) -> Option<ContextSize> {
        let row = self.ctx.db.read_blocking(|db| Ok(get_session_context(db, session_key).ok().flatten())).ok().flatten()?;
        let table = self.table()?;
        let declared = self.of.declared(self.app);
        let window = window_for_measure(&**table, &declared, row.model.as_deref(), row.window_tokens, row.estimated, row.used_tokens, model);
        let usage = classify_context(&**table, row.used_tokens, window);
        Some(size(usage.used, usage.size, usage.estimated))
    }

    fn find_claude_transcript(&self, cwd: &str, claude_session_id: &str) -> Option<String> {
        let found: PathBuf = topics_server_chat::external::claude_transcript_path::find_claude_transcript(&self.ctx.home, cwd, claude_session_id)?;
        Some(found.to_string_lossy().into_owned())
    }

    fn read_transcript(&self, path: &str) -> (SessionUsage, Option<ContextSize>) {
        let u = self.of.transcripts.lock().unwrap_or_else(PoisonError::into_inner).read(path.as_ref());
        let context = u.last_call.as_ref().and_then(|(tokens, model)| {
            let table = self.table()?;
            let window = self.of.declared(self.app).context_window_for(&**table, model.as_deref(), None);
            let usage = classify_context(&**table, *tokens, window);
            Some(size(usage.used, usage.size, usage.estimated))
        });
        (SessionUsage { billable_tokens: u.billable_tokens as i64, cache_read_tokens: u.cache_read_tokens as i64, cost_usd: u.cost_usd }, context)
    }

    /// Asked for a child being born, not for a row.
    fn estimate_basis(&self, _agent_ms: &[f64]) -> Option<Value> {
        None
    }
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use serde_json::json;
    use topics_server_chat::external::claude_transcript_path::claude_transcript_path;

    use super::*;
    use crate::wire::switch_on_tests::built;

    fn call(id: &str, input: u64, read: u64) -> String {
        let usage = json!({ "input_tokens": input, "output_tokens": 10, "cache_read_input_tokens": read });
        format!("{}\n", json!({ "type": "assistant", "message": { "id": id, "model": "claude-sonnet-4-5", "usage": usage } }))
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_child_asked_about_again_reads_only_what_was_appended() {
        let (_at, app) = built("weight").await;
        let weights = app.services.get::<ChildWeights>();
        let child = json!({ "cwd": "/work", "claudeSessionId": "s1" });
        assert_eq!(weights.cli(&app, &app.ctx, &child), None, "no transcript, no weight");

        let path = claude_transcript_path(&app.ctx.home, "/work", "s1");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let first = call("a", 100, 1000);
        std::fs::write(&path, &first).unwrap();
        let taken = || weights.transcripts.lock().unwrap().bytes_read();
        for _ in 0..200 {
            let weight = weights.cli(&app, &app.ctx, &child).unwrap();
            assert_eq!((&weight["billableTokens"], &weight["cacheReadTokens"], &weight["usedTokens"]), (&json!(110), &json!(1000), &json!(1100)), "{weight}");
        }
        assert_eq!(taken(), first.len() as u64, "two hundred questions, one read");

        let more = call("b", 200, 3000);
        std::fs::OpenOptions::new().append(true).open(&path).unwrap().write_all(more.as_bytes()).unwrap();
        for _ in 0..200 {
            let weight = weights.cli(&app, &app.ctx, &child).unwrap();
            assert_eq!((&weight["billableTokens"], &weight["cacheReadTokens"], &weight["usedTokens"]), (&json!(320), &json!(4000), &json!(3200)), "{weight}");
            assert!(weight["windowTokens"].as_i64().is_some_and(|w| w > 0) && weight["costCents"].is_i64(), "{weight}");
        }
        assert_eq!(taken(), (first.len() + more.len()) as u64, "only the appended bytes");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_native_child_weighs_what_its_engine_and_its_chat_measured() {
        let (_at, app) = built("weight-native").await;
        let weights = app.services.get::<ChildWeights>();
        let child = json!({ "runtime": "topics", "sessionKey": "topic:t", "model": "claude-sonnet-4-5" });
        assert_eq!(weights.native(&app, &app.ctx, &child), None);
        app.ctx
            .db
            .write(|db| {
                db.execute("INSERT INTO session_context (session_key, used_tokens, window_tokens, estimated, model, measured_at) VALUES ('topic:t', 5000, 200000, 0, 'claude-sonnet-4-5', 'x')", [])?;
                Ok(())
            })
            .await
            .unwrap();
        let weight = weights.native(&app, &app.ctx, &child).unwrap();
        assert_eq!((&weight["usedTokens"], &weight["billableTokens"], &weight["costCents"]), (&json!(5000), &json!(0), &json!(0)), "{weight}");
    }
}
