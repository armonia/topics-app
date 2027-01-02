//! The definition of a channel job lives outside Topics and can be rewritten
//! without a request: after each tick, what changed is judged again.

use std::sync::atomic::Ordering;
use std::sync::Arc;

use topics_server_metering::schedule::jobs::StartSubject;

use super::channel_job::Channels;
use super::{unsigned, Schedule};

pub fn spawn(schedule: &Arc<Schedule>) {
    if schedule.jobs.hooks.agent_job_mode() != "auto" || schedule.rejudging.swap(true, Ordering::SeqCst) {
        return;
    }
    let me = schedule.clone();
    tokio::spawn(async move {
        changed(&me).await;
        me.rejudging.store(false, Ordering::SeqCst);
    });
}

async fn changed(schedule: &Arc<Schedule>) {
    let Some(app) = schedule.app.upgrade() else { return };
    let (me, production) = (schedule.clone(), crate::wire::fleet::processes::refusal::production_root(&app.root));
    let found = tokio::task::spawn_blocking(move || {
        let channels = Channels::of(&me.db.ctx.home);
        me.db.run(|db| {
            let mut found = Vec::new();
            for job in me.jobs.open_to_rejudgement(db).map_err(|e| e.message)? {
                if unsigned::launched_changed(db, &job.id, job.project_id.as_deref(), &job.action, &channels) {
                    let project_path = super::ports::project_path(db, job.project_id.as_deref());
                    let subject = StartSubject { action: job.action.clone(), project_id: job.project_id.clone(), project_path };
                    found.push((job.id, unsigned::prepare(db, subject, None, production.clone(), &channels)));
                }
            }
            Ok(found)
        })
    })
    .await;
    let found = match found {
        Ok(Ok(found)) => found,
        Ok(Err(error)) => return eprintln!("[schedule] changed jobs not read: {error}"),
        Err(error) => return eprintln!("[schedule] changed jobs not read: {error}"),
    };
    for (id, prepared) in found {
        let app = app.clone();
        let verdict = unsigned::judge(prepared, |prompt| async move { crate::wire::chat_api::approvals::ask_reviewer(&app, prompt).await }).await;
        let me = schedule.clone();
        let applied = tokio::task::spawn_blocking(move || me.db.run(|db| me.jobs.apply_rejudgement(db, &id, verdict).map_err(|e| e.message))).await;
        if let Ok(Err(error)) = applied {
            eprintln!("[schedule] a new judgement was not applied: {error}");
        }
    }
}
