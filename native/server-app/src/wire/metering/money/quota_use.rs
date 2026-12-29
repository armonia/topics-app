//! `GET /api/usage/quota` (USAGE-40): its count off the caller's thread, the
//! answer kept ready, the days kept beside the database.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use axum::extract::Request;
use axum::response::Response;
use serde_json::Value;
use topics_server_core::js::now_ms;
use topics_server_core::{Ctx, Db, Reply};
use topics_server_metering::api::{
    list_transcripts, parse_quota_use_days, quota_use, DayStore, QuotaUseInput, SharedQuotaUse, TranscriptCalls, FIRST_DAYS,
};
use topics_server_metering::money::ports::Workspace;
use topics_server_metering::money::project_calls::OldStats;
use topics_server_shared::server::device_time_zone::device_time_zone;

use super::host::MeteringWorkspace;
use crate::App;

/// The count of the shared answer: a read connection, on the thread of the run.
pub(super) fn shared_quota_use(db: Db, home: PathBuf, history_file: PathBuf) -> SharedQuotaUse {
    let transcripts = Arc::new(Mutex::new((TranscriptCalls::default(), OldStats::default())));
    SharedQuotaUse::new(Arc::new(move |now: f64| -> Result<Value, String> {
        let mut cache = transcripts.lock().unwrap_or_else(|e| e.into_inner());
        let (calls, old) = &mut *cache;
        let settings = db.read_blocking(|c| Ok(topics_server_shared::api::get_app_settings(c))).map_err(|e| e.to_string())?;
        let zone = device_time_zone(&settings, &topics_server_shared::api::process_env());
        let files = list_transcripts(&home.join(".claude").join("projects"), old);
        let store = DayStore::of(db.path());
        db.read_blocking(|c| {
            let workspace = Arc::new(MeteringWorkspace::new(c, &home));
            let worktrees_root = workspace.worktrees_root();
            let input = QuotaUseInput {
                now,
                zone: &zone,
                history_file: &history_file,
                files: &files,
                home: &home,
                worktrees_root: &worktrees_root,
                store: store.as_ref(),
                first_days: Some(FIRST_DAYS),
            };
            Ok(quota_use(c, workspace, calls, &input))
        })
        .map_err(|e| e.to_string())?
    }))
}

pub(super) async fn answer(app: Arc<App>, req: Request) -> Response {
    let Some(shared) = app.services.find::<SharedQuotaUse>() else { return Reply::error(500, "Failed to count the quota used") };
    let days = parse_quota_use_days(topics_server_usage::js::param(req.uri().query().unwrap_or(""), "days").as_deref());
    // The first reader waits for the count: not on an async thread.
    let counted = tokio::task::spawn_blocking(move || shared.read(now_ms() as f64)).await;
    match counted.map_err(|e| e.to_string()).and_then(|counted| counted) {
        Ok(book) => Reply::json(book[days.to_string().as_str()].clone()),
        Err(why) => {
            eprintln!("[Usage] quota use failed: {why}");
            Reply::error(500, if why.is_empty() { "Failed to count the quota used" } else { &why })
        }
    }
}

/// After people are merged: the kept days and the ready answer name the old ones.
pub fn forget_quota_use(app: &App, ctx: &Ctx) {
    if let Some(store) = DayStore::of(ctx.db.path()) {
        store.clear();
    }
    if let Some(shared) = app.services.find::<SharedQuotaUse>() {
        shared.drop_answer();
    }
}
