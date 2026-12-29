//! While a deletion watches every table, whoever decides on how many rows a
//! write changed gets the same answer as with no watch. The Bun twin is
//! `server/lib/sqlite-changes.test.ts`.
//!
//! @covers CHAT-DELETE-01

use topics_server_attention::inbox::contract::ContractMessage;
use topics_server_attention::inbox::store::{self as inbox_store, CommitRound};
use topics_server_metering::schedule::deliver::registry;
use topics_server_metering::schedule::engine::{Engine, Executor, StartResult};
use topics_server_metering::schedule::ports::ScheduleHost;
use topics_server_metering::schedule::store::{Job, RunRow};

use super::*;

struct Host;

impl ScheduleHost for Host {
    fn now_ms(&self) -> i64 {
        NOW
    }
    fn device_zone(&self) -> String {
        "UTC".into()
    }
}

struct Runs;

impl Executor for Runs {
    fn start(&self, _db: &Connection, _job: &Job, _run: &RunRow, _now: i64) -> Result<StartResult, String> {
        Ok(StartResult::default())
    }
}

const NOW: i64 = 1_767_226_200_000; // 2026-01-01T00:10:00Z

/// Everything that decides on how many rows a write changed, on rows named after `tag`.
fn decisions(db: &Connection, tag: &str) -> Value {
    let claimed = [0, 1].map(|_| registry::claim(db, &format!("c-{tag}"), "mail", NOW).expect("claim"));
    registry::hold(db, &format!("h-{tag}"), "mail", &json!({}), NOW).expect("hold");
    let started = [0, 1].map(|_| registry::start(db, &format!("h-{tag}"), NOW).expect("start"));
    let leased = ["one", "two"].map(|owner| inbox_store::take_lease(db, tag, owner, NOW, 60_000).expect("lease"));
    let message = ContractMessage {
        id: format!("m-{tag}"), thread_id: None, message_id: None, in_reply_to: None, from: "a@example.test".into(), to: vec![],
        subject: "s".into(), snippet: "x".into(), auth_results: None, sent_at: None, received_at: "2026-01-01T00:10:00.000Z".into(),
    };
    let round = CommitRound { mailbox: tag, messages: std::slice::from_ref(&message), cursor: None, now_ms: NOW, lease_owner: None };
    let fresh = [0, 1].map(|_| inbox_store::commit_round(db, &round, &|_| false, &|_, _| Ok(())).expect("round").len());
    let action = json!({ "kind": "command", "argv": ["true"], "stdin": null, "cwd": null, "env": {}, "timeoutSec": 60 }).to_string();
    db.execute(
        "INSERT INTO scheduled_jobs (id, name, schedule_json, action_json, enabled, next_run_at, created_at, updated_at)
         VALUES (?1, ?1, ?2, ?3, 1, '2026-01-01T00:10:00.000Z', 'x', 'x')",
        params![tag, json!({ "kind": "every", "minutes": 10 }).to_string(), action],
    )
    .expect("job");
    let tick = Engine::new(Arc::new(Host), vec![("command", Arc::new(Runs) as Arc<dyn Executor>)]).tick(db).expect("tick");
    let run: String = db.query_row("SELECT status FROM scheduled_job_runs WHERE job_id = ?", [tag], |r| r.get(0)).expect("run");
    db.execute("UPDATE scheduled_jobs SET enabled = 0 WHERE id = ?", [tag]).expect("off");
    json!({ "claimed": claimed, "started": started, "leased": leased, "fresh": fresh, "ticked": tick.started.len(), "run": run })
}

#[tokio::test(flavor = "multi_thread")]
async fn claim_start_lease_new_mail_and_a_scheduled_run_answer_the_same_while_a_deletion_watches() {
    let f = fixture("counts").await;
    let answers = on_own_connection(&f.app.ctx, |db| {
        let off = decisions(db, "off");
        let watch = deletion::begin_watch(db, "2099-01-01", "1970-01-01")?;
        let on = decisions(db, "on");
        deletion::end_watch(db, watch)?;
        Ok([off, on])
    })
    .expect("answers");
    let expected = json!({ "claimed": [true, false], "started": [true, false], "leased": [true, false], "fresh": [1, 0], "ticked": 1, "run": "running" });
    assert_eq!(answers, [expected.clone(), expected]);
}
