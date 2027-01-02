//! `GET /api/worktrees/gc/plan`: the preview of a pass, answered while it works.

use std::time::Duration;

use serde_json::Value;
use topics_server_worktrees::api::{self as wt, GcRunner};

use super::honest;
use crate::App;

/// How long the first question waits for the whole preview before it answers
/// with what there is, and how long a follow-up waits.
const PREVIEW_WAIT: Duration = Duration::from_secs(6);
const FOLLOW_WAIT: Duration = Duration::from_secs(2);

/// The preview of a pass as `GET /api/worktrees/gc/plan` shows it; `None` when
/// it could not be built. One still working answers with `run`, to ask about it
/// again. Nothing is written. Blocks: on a blocking thread of the runtime.
pub(in crate::wire) fn gc_plan(app: &App, weigh: bool, run: Option<u64>) -> Result<Option<Value>, String> {
    let runner = app.services.find::<GcRunner>().ok_or("not wired: server-worktrees::GcRunner")?;
    let wait = if run.is_some() { FOLLOW_WAIT } else { PREVIEW_WAIT };
    let answer = runner.plan_within(weigh, run, wait, |work| {
        tokio::task::spawn_blocking(work);
    });
    let Some(wt::PreviewAnswer { mut plan, run }) = answer else { return Ok(None) };
    for planned in plan.entries.iter_mut().filter_map(|e| e.planned.as_mut()) {
        planned.reason = honest(app, &planned.reason);
    }
    let names: std::collections::HashMap<String, String> = app
        .ctx
        .db
        .read_blocking(|c| c.prepare("SELECT id, name FROM projects WHERE name IS NOT NULL")?.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect())
        .unwrap_or_default();
    let mut payload = wt::to_plan_payload(&plan, |id| names.get(id).cloned());
    payload.run = run;
    serde_json::to_value(payload).map(Some).map_err(|e| e.to_string())
}
